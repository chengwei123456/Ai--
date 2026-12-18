"""管理本机单进程运行任务、审批闸门、取消状态和持久化事件通知。"""

import asyncio
import json
import logging
from collections import defaultdict
from typing import Any
from uuid import uuid4

from sqlalchemy import select

from app.database import SessionFactory
from app.engine.agents import AgentExecutionError, AgentProvider
from app.engine.browser import BrowserExecutionError, run_browser_suite
from app.engine.graph import next_step, validate_graph
from app.models import EventRecord, NodeRunRecord, RunRecord, utc_now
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
            await self._finish(run_id, "manual", "run.timeout", {"reason": "运行超过 20 分钟上限"})
        except Exception as exc:
            logger.exception("Workflow run %s failed", run_id)
            safe_error = str(exc) if isinstance(exc, (AgentExecutionError, BrowserExecutionError)) else type(exc).__name__
            await self._finish(run_id, "failed", "run.failed", {"error": safe_error})
        finally:
            self.approvals.pop(run_id, None)
            self.approval_edits.pop(run_id, None)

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
        context: dict[str, Any] = {"requirement": requirement, "approved_spec": None, "proposal": None, "feedback": []}
        attempts: defaultdict[str, int] = defaultdict(int)
        retry_counts: defaultdict[str, int] = defaultdict(int)
        current_id: str | None = start_id
        while current_id is not None:
            if await self._status(run_id) == "cancelled":
                return
            node = by_id[current_id]
            attempts[node.id] += 1
            attempt = attempts[node.id]
            node_input = self._node_input(node.kind, context)
            await self._set_current_node(run_id, node.id, node.kind, attempt, node_input)
            await self.emit(run_id, "node.started", {"node_id": node.id, "kind": node.kind, "attempt": attempt})

            if node.kind == "start":
                output: dict[str, Any] = {"requirement": requirement}
            elif node.kind == "agent":
                role = str(node.config.get("role", "developer"))
                output, model_id = await self.agent_provider.run(
                    role=role,
                    requirement=requirement,
                    approved_spec=context["approved_spec"],
                    feedback=context["feedback"],
                    config=node.config,
                )
                output["model_id"] = model_id
                if role == "product":
                    context["approved_spec"] = output
                elif role == "developer":
                    context["proposal"] = output
            elif node.kind == "approval":
                approved = await self._wait_for_approval(run_id, node.id, context["approved_spec"])
                output = {"approved": approved}
                if not approved:
                    await self._complete_node(run_id, node.id, attempt, output, "rejected")
                    await self.emit(run_id, "node.completed", {"node_id": node.id, "attempt": attempt, "status": "rejected"})
                    return
                edits = self.approval_edits.get(run_id)
                if edits is not None and context["approved_spec"] is not None:
                    context["approved_spec"]["acceptance_criteria"] = edits
                    output["acceptance_criteria"] = edits
            elif node.kind == "browser_test":
                if context["proposal"] is None:
                    raise AgentExecutionError("浏览器测试节点没有收到开发 Agent 的结构化配置")
                output = await run_browser_suite(context["proposal"], run_id, attempt)
                context["last_test"] = output
                context["feedback"] = output["failures"]
            elif node.kind == "condition":
                last_test = context.get("last_test")
                if not isinstance(last_test, dict):
                    raise AgentExecutionError("结果判断节点没有可用的浏览器测试结果")
                output = {"passed": bool(last_test.get("passed")), "failure_count": len(last_test.get("failures", []))}
            elif node.kind == "retry":
                configured_limit = node.config.get("max_retries", 0)
                if isinstance(configured_limit, bool) or not isinstance(configured_limit, int):
                    raise AgentExecutionError(f"重试节点 {node.id} 的 max_retries 配置无效")
                maximum = configured_limit
                if retry_counts[node.id] >= maximum:
                    output = {"retry_limit": maximum, "retries_used": retry_counts[node.id], "exhausted": True}
                    await self._complete_node(run_id, node.id, attempt, output)
                    await self.emit(run_id, "node.completed", {"node_id": node.id, "attempt": attempt, "output": output})
                    await self._finish(run_id, "manual", "run.manual", {"reason": "已达到有限重试上限", **output})
                    return
                retry_counts[node.id] += 1
                output = {"retry_limit": maximum, "retries_used": retry_counts[node.id], "exhausted": False}
            elif node.kind == "end":
                output = {"delivered": True, "proposal": context["proposal"], "test": context.get("last_test")}
            else:
                raise AgentExecutionError(f"暂不支持的节点类型：{node.kind}")

            if await self._status(run_id) == "cancelled":
                return
            await self._complete_node(run_id, node.id, attempt, output)
            await self.emit(run_id, "node.completed", {"node_id": node.id, "attempt": attempt, "output": output})

            if node.kind == "end":
                await self._finish(run_id, "completed", "run.completed", {"node_id": node.id})
                return
            port = "true" if node.kind == "condition" and output["passed"] else (
                "false" if node.kind == "condition" else "next"
            )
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
        async with self.locks[run_id]:
            async with SessionFactory() as session:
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

    def _node_input(self, kind: str, context: dict[str, Any]) -> dict[str, Any]:
        if kind == "agent":
            return {
                "requirement": context["requirement"],
                "approved_spec": context["approved_spec"],
                "previous_test_feedback": context["feedback"],
            }
        if kind == "browser_test":
            return {"proposal": context["proposal"], "fixed_cases": ["T1", "T2", "T3", "T4", "T5"]}
        if kind == "condition":
            return {"test": context.get("last_test")}
        if kind == "approval":
            return {"requirement_spec": context["approved_spec"]}
        return {"context": kind}

