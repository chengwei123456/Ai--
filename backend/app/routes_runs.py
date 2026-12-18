"""运行创建、快照查询、人工审批和取消接口。"""

from fastapi import APIRouter, HTTPException, Query, Request
from sqlalchemy import desc, select

from app.database import SessionFactory
from app.engine.graph import GraphValidationError
from app.models import NodeRunRecord, RunRecord, WorkflowRecord
from app.run_manager import from_json
from app.schemas import ApprovalDecision, RunCreateRequest, Workflow

router = APIRouter(prefix="/api/runs", tags=["runs"])


@router.post("", status_code=202)
async def create_run(body: RunCreateRequest, request: Request):
    workflow_id = body.workflow_id
    workflow_version: int | None = None
    workflow = body.workflow
    if workflow_id is not None:
        async with SessionFactory() as session:
            statement = select(WorkflowRecord).where(WorkflowRecord.id == workflow_id)
            if body.version is not None:
                statement = statement.where(WorkflowRecord.version == body.version)
            else:
                statement = statement.order_by(desc(WorkflowRecord.version))
            saved = await session.scalar(statement.limit(1))
        if saved is None:
            raise HTTPException(status_code=404, detail="指定的工作流版本不存在")
        workflow = Workflow.model_validate_json(saved.graph_json)
        workflow_version = saved.version
    if workflow is None:
        raise HTTPException(status_code=422, detail="缺少工作流快照")
    try:
        record = await request.app.state.manager.create_run(
            workflow=workflow,
            workflow_id=workflow_id,
            workflow_version=workflow_version,
            name=body.name,
            requirement=body.requirement,
            project_files=[file.model_dump(exclude_none=True, exclude_defaults=True) for file in body.project_files],
        )
    except GraphValidationError as exc:
        raise HTTPException(status_code=422, detail=exc.errors) from exc
    return {"id": record.id, "status": record.status, "created_at": record.created_at}


@router.get("")
async def list_runs(limit: int = Query(default=50, ge=1, le=200), offset: int = Query(default=0, ge=0)):
    async with SessionFactory() as session:
        rows = (
            await session.scalars(
                select(RunRecord).order_by(desc(RunRecord.created_at)).offset(offset).limit(limit)
            )
        ).all()
    return {"items": [_run_summary(row) for row in rows], "limit": limit, "offset": offset}


@router.get("/{run_id}")
async def get_run(run_id: str):
    async with SessionFactory() as session:
        run = await session.get(RunRecord, run_id)
        if run is None:
            raise HTTPException(status_code=404, detail="运行记录不存在")
        nodes = (
            await session.scalars(
                select(NodeRunRecord).where(NodeRunRecord.run_id == run_id).order_by(NodeRunRecord.row_id)
            )
        ).all()
    return {
        **_run_summary(run),
        "snapshot": from_json(run.snapshot_json),
        "requirement": run.requirement,
        "node_runs": [_node_run_payload(node) for node in nodes],
    }


@router.post("/{run_id}/decision")
async def decide_run(run_id: str, body: ApprovalDecision, request: Request):
    result = await request.app.state.manager.decide(
        run_id, body.decision, body.comment, body.acceptance_criteria
    )
    if result.get("error") == "not_found":
        raise HTTPException(status_code=404, detail="运行记录不存在")
    if result.get("error") == "conflict":
        raise HTTPException(status_code=409, detail=f"运行当前状态为 {result['status']}，不能重复审批")
    return result


@router.post("/{run_id}/cancel")
async def cancel_run(run_id: str, request: Request):
    result = await request.app.state.manager.cancel(run_id)
    if result.get("error") == "not_found":
        raise HTTPException(status_code=404, detail="运行记录不存在")
    if result.get("error") == "conflict":
        raise HTTPException(status_code=409, detail=f"运行当前状态为 {result['status']}，不能取消")
    return result


def _run_summary(run: RunRecord) -> dict:
    return {
        "id": run.id,
        "workflow_id": run.workflow_id,
        "workflow_version": run.workflow_version,
        "name": run.name,
        "status": run.status,
        "current_node_id": run.current_node_id,
        "last_seq": run.last_seq,
        "created_at": run.created_at,
        "updated_at": run.updated_at,
    }


def _node_run_payload(node: NodeRunRecord) -> dict:
    try:
        error = from_json(node.error) if node.error else None
    except (TypeError, ValueError):
        error = {"code": "NodeError", "message": node.error, "retryable": False}
    return {
        "node_id": node.node_id,
        "node_kind": node.node_kind,
        "attempt": node.attempt,
        "status": node.status,
        "input": from_json(node.input_json, {}),
        "output": from_json(node.output_json),
        "error": error,
        "started_at": node.started_at,
        "completed_at": node.completed_at,
    }
