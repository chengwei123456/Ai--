"""基于已持久化事件序号的 SSE 实时推送与断线续传。"""

import asyncio
import json
import time
from typing import AsyncIterator

from fastapi import APIRouter, Header, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from sqlalchemy import select

from app.database import SessionFactory
from app.models import EventRecord, RunRecord
from app.run_manager import from_json

router = APIRouter(prefix="/api/runs", tags=["run events"])
TERMINAL = {"completed", "manual", "rejected", "cancelled", "failed", "interrupted"}


@router.get("/{run_id}/events")
async def stream_events(
    run_id: str,
    request: Request,
    last_event_id: str | None = Header(default=None, alias="Last-Event-ID"),
    after: int | None = Query(default=None, ge=0),
):
    raw_cursor = last_event_id if last_event_id is not None else after
    try:
        cursor = max(0, int(raw_cursor or 0))
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Last-Event-ID 必须是非负整数") from exc
    async with SessionFactory() as session:
        if await session.get(RunRecord, run_id) is None:
            raise HTTPException(status_code=404, detail="运行记录不存在")

    async def event_stream() -> AsyncIterator[str]:
        nonlocal cursor
        last_heartbeat = time.monotonic()
        while not await request.is_disconnected():
            async with SessionFactory() as session:
                rows = (
                    await session.scalars(
                        select(EventRecord)
                        .where(EventRecord.run_id == run_id, EventRecord.seq > cursor)
                        .order_by(EventRecord.seq)
                        .limit(200)
                    )
                ).all()
                run = await session.get(RunRecord, run_id)
                terminal = run is None or run.status in TERMINAL
                last_seq = run.last_seq if run else cursor
            for row in rows:
                cursor = row.seq
                payload = json.dumps(from_json(row.payload_json, {}), ensure_ascii=False, separators=(",", ":"))
                yield f"id: {row.seq}\nevent: {row.type}\ndata: {payload}\n\n"
            if terminal and cursor >= last_seq:
                return
            if rows:
                continue

            # 短轮询避免“查完数据库、等待通知”之间丢失唤醒；空闲连接每 10 秒发心跳。
            condition = request.app.state.manager.conditions[run_id]
            try:
                async with condition:
                    await asyncio.wait_for(condition.wait(), timeout=1)
            except TimeoutError:
                if time.monotonic() - last_heartbeat >= 10:
                    last_heartbeat = time.monotonic()
                    yield ": keep-alive\n\n"

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "Connection": "keep-alive", "X-Accel-Buffering": "no"},
    )
