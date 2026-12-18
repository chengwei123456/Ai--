"""FastAPI 应用入口与单进程运行期的资源生命周期管理。"""

import asyncio
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from app.database import close_database, initialize_database
from app.project_tasks import router as project_tasks_router
from app.routes_events import router as events_router
from app.routes_model_providers import router as model_providers_router
from app.routes_runs import router as runs_router
from app.routes_workflows import router as workflows_router
from app.run_manager import RunManager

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
app.include_router(model_providers_router)
app.include_router(project_tasks_router)
app.include_router(runs_router)
app.include_router(events_router)


@app.exception_handler(RequestValidationError)
async def redact_sensitive_validation_inputs(_: Request, exc: RequestValidationError):
    """避免 API Key 和用户项目文本进入校验错误响应。"""
    errors = []
    for original in exc.errors():
        error = dict(original)
        location = error.get("loc", ())
        sensitive_location = {
            str(part).lower().replace("_", "").replace("-", "")
            for part in location
        }
        if (
            "apikey" in sensitive_location
            or "content" in sensitive_location
            or "originalcontent" in sensitive_location
        ):
            error["input"] = "[REDACTED]"
        errors.append(error)
    return JSONResponse(status_code=422, content=jsonable_encoder({"detail": errors}))


@app.get("/api/health")
async def health():
    return {"ok": True}
