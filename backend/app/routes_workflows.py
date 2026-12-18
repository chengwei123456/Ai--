"""工作流图的结构校验、版本保存与读取接口。"""

from uuid import uuid4

from fastapi import APIRouter, HTTPException, Query
from sqlalchemy import desc, func, select

from app.database import SessionFactory
from app.engine.graph import GraphValidationError, validate_graph
from app.models import WorkflowRecord
from app.run_manager import from_json
from app.schemas import Workflow, WorkflowRenameRequest, WorkflowSaveRequest

router = APIRouter(prefix="/api/workflows", tags=["workflows"])


@router.post("/validate")
async def validate_workflow(workflow: Workflow):
    try:
        validate_graph(workflow)
    except GraphValidationError as exc:
        return {"valid": False, "errors": exc.errors}
    return {"valid": True, "node_count": len(workflow.nodes), "edge_count": len(workflow.edges)}


@router.post("", status_code=201)
async def save_workflow(request: WorkflowSaveRequest):
    try:
        validate_graph(request.graph)
    except GraphValidationError as exc:
        raise HTTPException(status_code=422, detail=exc.errors) from exc

    workflow_id = request.id or str(uuid4())
    async with SessionFactory() as session:
        latest = await session.scalar(
            select(func.max(WorkflowRecord.version)).where(WorkflowRecord.id == workflow_id)
        )
        version = (latest or 0) + 1
        record = WorkflowRecord(
            id=workflow_id,
            name=request.name,
            version=version,
            graph_json=request.graph.model_dump_json(),
        )
        session.add(record)
        await session.commit()
        await session.refresh(record)
    return {
        "id": workflow_id,
        "name": request.name,
        "version": version,
        "created_at": record.created_at,
        "graph": request.graph.model_dump(),
    }


@router.get("")
async def list_workflows():
    async with SessionFactory() as session:
        rows = (await session.scalars(select(WorkflowRecord).order_by(desc(WorkflowRecord.created_at)))).all()
    latest: dict[str, WorkflowRecord] = {}
    for row in rows:
        if row.id not in latest:
            latest[row.id] = row
    return {"items": [_workflow_payload(row, include_graph=False) for row in latest.values()]}


@router.get("/{workflow_id}")
async def get_workflow(workflow_id: str, version: int | None = Query(default=None, ge=1)):
    async with SessionFactory() as session:
        statement = select(WorkflowRecord).where(WorkflowRecord.id == workflow_id)
        statement = (
            statement.where(WorkflowRecord.version == version)
            if version
            else statement.order_by(desc(WorkflowRecord.version))
        )
        record = await session.scalar(statement.limit(1))
    if record is None:
        raise HTTPException(status_code=404, detail="工作流不存在")
    return _workflow_payload(record, include_graph=True)


@router.get("/{workflow_id}/versions")
async def list_workflow_versions(workflow_id: str):
    async with SessionFactory() as session:
        rows = (
            await session.scalars(
                select(WorkflowRecord)
                .where(WorkflowRecord.id == workflow_id)
                .order_by(desc(WorkflowRecord.version))
            )
        ).all()
    if not rows:
        raise HTTPException(status_code=404, detail="工作流不存在")
    return {"items": [_workflow_payload(row, include_graph=False) for row in rows]}


@router.patch("/{workflow_id}")
async def rename_workflow(workflow_id: str, request: WorkflowRenameRequest):
    async with SessionFactory() as session:
        rows = (
            await session.scalars(
                select(WorkflowRecord).where(WorkflowRecord.id == workflow_id)
            )
        ).all()
        if not rows:
            raise HTTPException(status_code=404, detail="工作流不存在")
        # 名称属于工作流本身，历史版本列表统一展示当前名称。
        for row in rows:
            row.name = request.name
        await session.commit()
    return {"id": workflow_id, "name": request.name}


def _workflow_payload(record: WorkflowRecord, *, include_graph: bool) -> dict:
    result = {"id": record.id, "name": record.name, "version": record.version, "created_at": record.created_at}
    if include_graph:
        result["graph"] = from_json(record.graph_json)
    return result
