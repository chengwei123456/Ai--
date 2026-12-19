"""管理本机单进程运行任务、审批闸门、取消状态和持久化事件通知。"""

import asyncio
import difflib
import json
import logging
from base64 import b64decode
from binascii import Error as Base64Error
from collections import defaultdict
from typing import Any
from uuid import uuid4

from sqlalchemy import select

from app.database import SessionFactory
from app.engine.agents import AgentExecutionError, AgentProvider
from app.engine.browser import BrowserExecutionError, run_browser_suite
from app.engine.graph import next_step, validate_graph
from app.models import EventRecord, NodeRunRecord, RunRecord, utc_now
from app.project_access import validate_workspace_path
from app.schemas import Workflow

logger = logging.getLogger(__name__)
TERMINAL_STATUSES = {"completed", "manual", "rejected", "cancelled", "failed", "interrupted"}
MAX_RUN_SECONDS = 20 * 60


def to_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), default=str)


def from_json(value: str | None, fallback: Any = None) -> Any:
    if value is None:
        return fallback
    return json.loads(value)


class RunManager:
    """封装运行状态转换，避免 API 路由与执行器各自改写状态。"""

    def __init__(self) -> None:
        self.tasks: dict[str, asyncio.Task[None]] = {}
        self.approvals: dict[str, asyncio.Future[bool]] = {}
        self.approval_edits: dict[str, list[str]] = {}
        self.project_inputs: dict[str, dict[str, Any]] = {}
        self.locks: defaultdict[str, asyncio.Lock] = defaultdict(asyncio.Lock)
        self.conditions: defaultdict[str, asyncio.Condition] = defaultdict(asyncio.Condition)
        self.agent_provider = AgentProvider()

    async def interrupt_orphaned_runs(self) -> None:
        """单进程服务重启后，无法恢复的任务明确标记 interrupted。"""
        async with SessionFactory() as session:
            result = await session.scalars(
                select(RunRecord).where(RunRecord.status.in_(["queued", "running", "waiting_approval"]))
            )
            for run in result:
                interrupted_error = {
                    "code": "RunInterrupted",
                    "message": "服务进程重启，节点执行未自动恢复",
                    "retryable": True,
                }
                if run.current_node_id:
                    active = await session.scalar(
                        select(NodeRunRecord)
                        .where(
                            NodeRunRecord.run_id == run.id,
                            NodeRunRecord.node_id == run.current_node_id,
                            NodeRunRecord.status == "running",
                        )
                        .order_by(NodeRunRecord.row_id.desc())
                    )
                    if active is not None:
                        active.status = "interrupted"
                        active.error = to_json(interrupted_error)
                        active.completed_at = utc_now()
                run.status = "interrupted"
                run.updated_at = utc_now()
                session.add(
                    EventRecord(
                        run_id=run.id,
                        seq=run.last_seq + 1,
                        type="run.interrupted",
                        payload_json=to_json({"reason": "服务进程重启，任务未自动恢复"}),
                    )
                )
                run.last_seq += 1
            await session.commit()

    async def create_run(
        self,
        *,
        workflow: Workflow,
        workflow_id: str | None,
        workflow_version: int | None,
        name: str,
        requirement: str,
        project_files: list[dict[str, str]] | None = None,
    ) -> RunRecord:
        validate_graph(workflow)
        run_id = str(uuid4())
        record = RunRecord(
            id=run_id,
            workflow_id=workflow_id,
            workflow_version=workflow_version,
            name=name,
            snapshot_json=workflow.model_dump_json(),
            requirement=requirement,
            status="queued",
            last_seq=0,
        )
        async with SessionFactory() as session:
            session.add(record)
            await session.commit()
        self.project_inputs[run_id] = {"project_files": project_files or []}
        await self.emit(run_id, "run.started", {"status": "queued", "name": name})
        self.tasks[run_id] = asyncio.create_task(self._run(run_id), name=f"agentcanvas:{run_id}")
        return record

    async def emit(self, run_id: str, event_type: str, payload: dict[str, Any]) -> int:
        """以单运行互斥锁分配序号并先提交数据库，再唤醒 SSE 订阅者。"""
        async with self.locks[run_id]:
            seq = await self._append_event_locked(run_id, event_type, payload)
        async with self.conditions[run_id]:
            self.conditions[run_id].notify_all()
        return seq

    async def _append_event_locked(self, run_id: str, event_type: str, payload: dict[str, Any]) -> int:
        async with SessionFactory() as session:
            run = await session.get(RunRecord, run_id)
            if run is None:
                return 0
            run.last_seq += 1
            seq = run.last_seq
            session.add(
                EventRecord(run_id=run_id, seq=seq, type=event_type, payload_json=to_json(payload))
            )
            await session.commit()
        return seq

    async def decide(
        self,
        run_id: str,
        decision: str,
        comment: str,
        acceptance_criteria: list[str] | None = None,
    ) -> dict[str, Any]:
        """审批只允许成功消费一次；驳回会直接结束，不会唤醒后续 Agent。"""
        async with self.locks[run_id]:
            async with SessionFactory() as session:
                run = await session.get(RunRecord, run_id)
                if run is None:
                    return {"error": "not_found"}
                if run.status != "waiting_approval":
                    return {"error": "conflict", "status": run.status}
                run.status = "running" if decision == "approve" else "rejected"
                run.updated_at = utc_now()
                seq = run.last_seq + 1
                run.last_seq = seq
                session.add(
                    EventRecord(
                        run_id=run_id,
                        seq=seq,
                        type="approval.decided",
                        payload_json=to_json(
                            {
                                "decision": decision,
                                "comment": comment,
                                "acceptance_criteria": acceptance_criteria,
                            }
                        ),
                    )
                )
                await session.commit()
            future = self.approvals.get(run_id)
            if acceptance_criteria is not None:
                self.approval_edits[run_id] = acceptance_criteria
            if future is not None and not future.done():
                future.set_result(decision == "approve")
        async with self.conditions[run_id]:
            self.conditions[run_id].notify_all()
        return {"status": "running" if decision == "approve" else "rejected"}

    async def cancel(self, run_id: str) -> dict[str, Any]:
        """先原子地落下 cancelled，再取消 task，迟到结果不能覆盖终态。"""
        async with self.locks[run_id]:
            async with SessionFactory() as session:
                run = await session.get(RunRecord, run_id)
                if run is None:
                    return {"error": "not_found"}
                if run.status in TERMINAL_STATUSES:
                    return {"error": "conflict", "status": run.status}
                run.status = "cancelled"
                run.updated_at = utc_now()
                if run.current_node_id:
                    active = await session.scalar(
                        select(NodeRunRecord)
                        .where(
                            NodeRunRecord.run_id == run_id,
                            NodeRunRecord.node_id == run.current_node_id,
                            NodeRunRecord.status == "running",
                        )
                        .order_by(NodeRunRecord.row_id.desc())
                    )
                    if active is not None:
                        active.status = "cancelled"
                        active.error = "运行被用户取消"
                        active.completed_at = utc_now()
                run.last_seq += 1
                session.add(
                    EventRecord(
                        run_id=run_id,
                        seq=run.last_seq,
                        type="run.cancelled",
                        payload_json=to_json({"status": "cancelled"}),
                    )
                )
                await session.commit()
            task = self.tasks.get(run_id)
            if task is not None and not task.done():
                task.cancel()
            future = self.approvals.get(run_id)
            if future is not None and not future.done():
                future.cancel()
        async with self.conditions[run_id]:
            self.conditions[run_id].notify_all()
        return {"status": "cancelled"}

    async def _run(self, run_id: str) -> None:
        try:
            await asyncio.wait_for(self._execute(run_id), timeout=MAX_RUN_SECONDS)
        except asyncio.CancelledError:
            # cancel() 已持久化终态；此处故意不再写状态，防止覆盖它。
            raise
        except TimeoutError:
            error = {"code": "TimeoutError", "message": "运行超过 20 分钟上限", "retryable": True}
            await self._fail_current_node(run_id, error)
            await self._finish(run_id, "manual", "run.timeout", {"reason": error["message"], "error": error})
        except Exception as exc:
            logger.exception("Workflow run %s failed", run_id)
            safe_error = str(exc) if isinstance(exc, (AgentExecutionError, BrowserExecutionError)) else type(exc).__name__
            error = {
                "code": type(exc).__name__,
                "message": safe_error,
                "retryable": False,
            }
            await self._fail_current_node(run_id, error)
            await self._finish(run_id, "failed", "run.failed", {"error": error})
        finally:
            self.approvals.pop(run_id, None)
            self.approval_edits.pop(run_id, None)
            self.project_inputs.pop(run_id, None)

    async def _execute(self, run_id: str) -> None:
        async with SessionFactory() as session:
            record = await session.get(RunRecord, run_id)
            if record is None:
                return
            workflow = Workflow.model_validate_json(record.snapshot_json)
            requirement = record.requirement
        validate_graph(workflow)

        by_id = {node.id: node for node in workflow.nodes}
        start_id = next(node.id for node in workflow.nodes if node.kind == "start")
        context: dict[str, Any] = {
            "run": {
                "id": run_id,
                "requirement": requirement,
                **self.project_inputs.get(run_id, {"project_files": []}),
            },
            "nodes": {},
        }
        attempts: defaultdict[str, int] = defaultdict(int)
        retry_counts: defaultdict[str, int] = defaultdict(int)
        current_id: str | None = start_id
        while current_id is not None:
            if await self._status(run_id) == "cancelled":
                return
            node = by_id[current_id]
            attempts[node.id] += 1
            attempt = attempts[node.id]
            try:
                node_input = self._node_input(workflow, node, attempt, context)
            except Exception:
                incoming_ids = [edge.source for edge in workflow.edges if edge.target == node.id]
                await self._set_current_node(
                    run_id,
                    node.id,
                    node.kind,
                    attempt,
                    {
                        "run": context["run"],
                        "node": {"id": node.id, "kind": node.kind, "attempt": attempt},
                        "upstream": {
                            source_id: context["nodes"][source_id]["output"]
                            for source_id in incoming_ids
                            if source_id in context["nodes"]
                        },
                    },
                )
                raise
            await self._set_current_node(run_id, node.id, node.kind, attempt, node_input)
            await self.emit(
                run_id,
                "node.started",
                {"node_id": node.id, "kind": node.kind, "attempt": attempt, "input": node_input},
            )

            if node.kind == "start":
                data: dict[str, Any] = {"requirement": requirement}
                metadata: dict[str, Any] = {"executor": "start"}
            elif node.kind == "agent":
                agent_inputs = {
                    "requirement": requirement,
                    "project_files": context["run"].get("project_files", []),
                    "upstream": node_input["upstream"],
                }
                data, metadata = await self.agent_provider.run(
                    inputs=agent_inputs,
                    config=node.config,
                )
            elif node.kind in {"approval", "project_apply"}:
                approval_spec = node_input
                if node.kind == "project_apply":
                    changes = _project_changes_from_upstream(node_input["upstream"])
                    changes = self._project_changes(changes, context["run"])
                    approval_spec = {
                        "summary": f"确认写回全部 {len(changes)} 个项目文件改动",
                        "project_changes": changes,
                    }
                approved = await self._wait_for_approval(run_id, node.id, approval_spec)
                data = {"approved": approved}
                metadata = {"executor": "project_apply" if node.kind == "project_apply" else "approval"}
                if not approved:
                    output = {"data": data, "meta": metadata}
                    await self._complete_node(run_id, node.id, attempt, output, "rejected")
                    await self.emit(
                        run_id,
                        "node.completed",
                        {"node_id": node.id, "attempt": attempt, "status": "rejected", "output": output},
                    )
                    return
                edits = self.approval_edits.get(run_id)
                if edits is not None:
                    data["acceptance_criteria"] = edits
                if node.kind == "project_apply":
                    data["applied_paths"] = [change["path"] for change in approval_spec["project_changes"]]
            elif node.kind == "browser_test":
                upstream_values = _upstream_data(node_input["upstream"])
                proposal = next(
                    (
                        source_data["proposal"]
                        for source_data in upstream_values
                        if isinstance(source_data, dict) and isinstance(source_data.get("proposal"), dict)
                    ),
                    None,
                )
                if proposal is None:
                    proposal = next(
                        (
                            source_data
                            for source_data in upstream_values
                            if isinstance(source_data, dict)
                            and {"duration_ms", "restart_on_click", "max_visible"}.intersection(source_data)
                        ),
                        None,
                    )
                if not isinstance(proposal, dict):
                    raise AgentExecutionError("浏览器测试节点需要上游 Agent 输出 proposal 对象")
                data = await run_browser_suite(proposal, run_id, attempt)
                metadata = {"executor": "playwright"}
            elif node.kind == "condition":
                field = str(node.config.get("condition_field", "value"))
                missing = object()
                actual = next(
                    (
                        source_data[field]
                        for source_data in _upstream_data(node_input["upstream"])
                        if isinstance(source_data, dict) and field in source_data
                    ),
                    missing,
                )
                if actual is missing:
                    raise AgentExecutionError(f"上游 Agent 输出中缺少判断字段：{field}")
                expected = node.config.get("condition_value", True)
                operator = str(node.config.get("condition_operator", "equals"))
                passed = _compare(actual, operator, expected)
                data = {"passed": passed, "actual": actual, "expected": expected, "operator": operator}
                metadata = {"executor": "condition"}
            elif node.kind == "retry":
                configured_limit = node.config.get("max_retries", 0)
                if isinstance(configured_limit, bool) or not isinstance(configured_limit, int):
                    raise AgentExecutionError(f"重试节点 {node.id} 的 max_retries 配置无效")
                maximum = configured_limit
                if retry_counts[node.id] >= maximum:
                    data = {"retry_limit": maximum, "retries_used": retry_counts[node.id], "exhausted": True}
                    output = {"data": data, "meta": {"executor": "retry"}}
                    await self._complete_node(run_id, node.id, attempt, output)
                    await self.emit(
                        run_id, "node.completed", {"node_id": node.id, "attempt": attempt, "output": output}
                    )
                    await self._finish(run_id, "manual", "run.manual", {"reason": "已达到有限重试上限", **data})
                    return
                retry_counts[node.id] += 1
                data = {"retry_limit": maximum, "retries_used": retry_counts[node.id], "exhausted": False}
                metadata = {"executor": "retry"}
            elif node.kind == "end":
                data = {
                    "delivered": True,
                    "requirement": requirement,
                    "project_files": context["run"].get("project_files", []),
                    "upstream": node_input["upstream"],
                }
                metadata = {"executor": "end"}
            else:
                raise AgentExecutionError(f"暂不支持的节点类型：{node.kind}")

            if await self._status(run_id) == "cancelled":
                return
            output = {"data": data, "meta": metadata}
            await self._complete_node(run_id, node.id, attempt, output)
            context["nodes"][node.id] = {"input": node_input, "output": output}
            await self.emit(
                run_id,
                "node.completed",
                {"node_id": node.id, "attempt": attempt, "output": output},
            )

            if node.kind == "end":
                await self._finish(run_id, "completed", "run.completed", {"node_id": node.id})
                return
            port = ("true" if data["passed"] else "false") if node.kind == "condition" else "next"
            target_id = next_step(workflow, node.id, port)
            if target_id is None:
                raise AgentExecutionError(f"节点 {node.id} 的出口 {port} 没有后继节点")
            await self.emit(run_id, "edge.traversed", {"source": node.id, "port": port, "target": target_id})
            current_id = target_id

    async def _wait_for_approval(
        self, run_id: str, node_id: str, spec: dict[str, Any] | None
    ) -> bool:
        async with self.locks[run_id]:
            if await self._status(run_id) == "cancelled":
                return False
            async with SessionFactory() as session:
                run = await session.get(RunRecord, run_id)
                if run is None or run.status == "cancelled":
                    return False
                run.status = "waiting_approval"
                run.updated_at = utc_now()
                run.last_seq += 1
                session.add(
                    EventRecord(
                        run_id=run_id,
                        seq=run.last_seq,
                        type="approval.required",
                        payload_json=to_json({"node_id": node_id, "spec": spec}),
                    )
                )
                await session.commit()
            future: asyncio.Future[bool] = asyncio.get_running_loop().create_future()
            self.approvals[run_id] = future
        async with self.conditions[run_id]:
            self.conditions[run_id].notify_all()
        return await future

    async def _set_current_node(
        self, run_id: str, node_id: str, kind: str, attempt: int, node_input: dict[str, Any]
    ) -> None:
        async with SessionFactory() as session:
            run = await session.get(RunRecord, run_id)
            if run is None or run.status == "cancelled":
                raise asyncio.CancelledError
            run.status = "running"
            run.current_node_id = node_id
            run.updated_at = utc_now()
            session.add(
                NodeRunRecord(
                    run_id=run_id,
                    node_id=node_id,
                    node_kind=kind,
                    attempt=attempt,
                    status="running",
                    input_json=to_json(node_input),
                )
            )
            await session.commit()

    async def _complete_node(
        self,
        run_id: str,
        node_id: str,
        attempt: int,
        output: dict[str, Any],
        status: str = "completed",
    ) -> None:
        async with SessionFactory() as session:
            row = await session.scalar(
                select(NodeRunRecord).where(
                    NodeRunRecord.run_id == run_id,
                    NodeRunRecord.node_id == node_id,
                    NodeRunRecord.attempt == attempt,
                )
            )
            if row is None:
                return
            row.status = status
            row.output_json = to_json(output)
            row.completed_at = utc_now()
            await session.commit()

    async def _finish(
        self, run_id: str, status: str, event_type: str, payload: dict[str, Any]
    ) -> None:
        async with self.locks[run_id], SessionFactory() as session:
            run = await session.get(RunRecord, run_id)
            if run is None or run.status in TERMINAL_STATUSES:
                return
            run.status = status
            run.current_node_id = None
            run.updated_at = utc_now()
            run.last_seq += 1
            session.add(
                EventRecord(
                    run_id=run_id,
                    seq=run.last_seq,
                    type=event_type,
                    payload_json=to_json(payload),
                )
            )
            await session.commit()
        async with self.conditions[run_id]:
            self.conditions[run_id].notify_all()

    async def _status(self, run_id: str) -> str | None:
        async with SessionFactory() as session:
            run = await session.get(RunRecord, run_id)
            return run.status if run else None

    def _node_input(self, workflow: Workflow, node: Any, attempt: int, context: dict[str, Any]) -> dict[str, Any]:
        """为节点保留任务上下文和所有直接上游输出。"""
        incoming_ids = [edge.source for edge in workflow.edges if edge.target == node.id]
        upstream = {
            source_id: context["nodes"][source_id]["output"]
            for source_id in incoming_ids
            if source_id in context["nodes"]
        }
        return {
            "run": context["run"],
            "node": {"id": node.id, "kind": node.kind, "attempt": attempt},
            "upstream": upstream,
        }

    @staticmethod
    def _project_changes(value: Any, run_input: dict[str, Any]) -> list[dict[str, Any]]:
        if not isinstance(value, list) or not value:
            raise AgentExecutionError("项目文件写回节点需要至少一项 changes")
        originals = {file["path"]: file for file in run_input.get("project_files", [])}
        changes: list[dict[str, Any]] = []
        seen: set[str] = set()
        for item in value:
            if not isinstance(item, dict) or not isinstance(item.get("path"), str):
                raise AgentExecutionError("项目文件改动必须包含 path 和 content")
            content = item.get("content", item.get("proposed_content"))
            if not isinstance(content, str):
                raise AgentExecutionError("项目文件改动必须包含文本 content")
            try:
                path = validate_workspace_path(item["path"])
            except ValueError as exc:
                raise AgentExecutionError("项目文件改动包含不安全的路径") from exc
            if path in seen:
                raise AgentExecutionError("项目文件改动中存在重复路径")
            seen.add(path)
            is_new = path not in originals
            original = originals.get(path)
            encoding = item.get("encoding", original.get("encoding", "utf-8") if original else "utf-8")
            if encoding not in {"utf-8", "base64"}:
                raise AgentExecutionError("项目文件改动 encoding 必须是 utf-8 或 base64")
            if encoding == "base64":
                try:
                    b64decode(content, validate=True)
                except (Base64Error, ValueError) as exc:
                    raise AgentExecutionError("base64 项目文件改动格式无效") from exc
            original_content = original["content"] if original else None
            original_encoding = original.get("encoding", "utf-8") if original else None
            diff = "".join(difflib.unified_diff(
                (original_content or "").splitlines(keepends=True), content.splitlines(keepends=True),
                fromfile=f"a/{path}", tofile=f"b/{path}",
            ))
            changes.append({
                "path": path,
                "original_content": original_content,
                "original_encoding": original_encoding,
                "proposed_content": content,
                "encoding": encoding,
                "is_new": is_new,
                "diff": diff,
            })
        return changes

    async def _fail_current_node(self, run_id: str, error: dict[str, Any]) -> None:
        """先把统一格式的错误写入当前节点记录，再结束整次运行。"""
        async with SessionFactory() as session:
            run = await session.get(RunRecord, run_id)
            if run is None or run.current_node_id is None:
                return
            row = await session.scalar(
                select(NodeRunRecord)
                .where(
                    NodeRunRecord.run_id == run_id,
                    NodeRunRecord.node_id == run.current_node_id,
                    NodeRunRecord.status == "running",
                )
                .order_by(NodeRunRecord.row_id.desc())
            )
            if row is None:
                return
            row.status = "failed"
            row.error = to_json(error)
            row.completed_at = utc_now()
            node_id = row.node_id
            await session.commit()
        await self.emit(run_id, "node.failed", {"node_id": node_id, "error": error})


def _upstream_data(upstream: dict[str, Any]) -> list[Any]:
    return [output.get("data") for output in upstream.values() if isinstance(output, dict) and "data" in output]


def _project_changes_from_upstream(upstream: dict[str, Any]) -> list[Any]:
    changes: list[Any] = []
    for source_data in _upstream_data(upstream):
        if not isinstance(source_data, dict):
            continue
        proposed = source_data.get("changes")
        if isinstance(proposed, list) and proposed:
            changes.extend(proposed)
        elif isinstance(source_data.get("filename"), str) and isinstance(source_data.get("content"), str):
            changes.append({
                "path": source_data["filename"],
                "content": source_data["content"],
                "encoding": source_data.get("encoding", "utf-8"),
            })
        elif isinstance(source_data.get("html"), str) and source_data["html"].strip():
            changes.append({
                "path": source_data.get("filename", "index.html"),
                "content": source_data["html"],
                "encoding": "utf-8",
            })
    return changes


def _compare(actual: Any, operator: str, expected: Any) -> bool:
    """用有限且确定的运算符判断条件节点的输入。"""
    operations = {
        "equals": lambda: actual == expected,
        "not_equals": lambda: actual != expected,
        "truthy": lambda: bool(actual),
        "contains": lambda: expected in actual,
    }
    if operator not in operations:
        raise AgentExecutionError(f"不支持的判断运算符：{operator}")
    try:
        return bool(operations[operator]())
    except TypeError as exc:
        raise AgentExecutionError(f"判断运算符 {operator} 与输入类型不兼容") from exc

