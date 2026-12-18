"""FastAPI 应用入口与单进程运行期的资源生命周期管理。"""

import asyncio
from contextlib import asynccontextmanager

from fastapi import FastAPI

from app.database import close_database, initialize_database
from app.run_manager import RunManager
from app.routes_runs import router as runs_router
from app.routes_events import router as events_router
from app.routes_workflows import router as workflows_router

manager = RunManager()


@asynccontextmanager
async def lifespan(_: FastAPI):
    await initialize_database()
    await manager.interrupt_orphaned_runs()
    yield
    # 单进程 demo 没有持久化任务队列；未完成任务留在数据库，下次启动标为 interrupted。
    tasks = [task for task in manager.tasks.values() if not task.done()]
    for task in tasks:
        task.cancel()
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)
    await close_database()


app = FastAPI(title="AgentCanvas API", version="0.2.0", lifespan=lifespan)
app.state.manager = manager
app.include_router(workflows_router)
app.include_router(runs_router)
app.include_router(events_router)


@app.get("/api/health")
async def health():
    return {"ok": True}
