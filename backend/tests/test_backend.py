"""Regression coverage for generic graph execution, data mapping, and run APIs."""

import os
import sqlite3
import tempfile
import time

os.environ.setdefault("AGENTCANVAS_DATA_DIR", tempfile.mkdtemp(prefix="agentcanvas-tests-"))
os.environ.setdefault("AGENTCANVAS_AGENT_MODE", "mock")

import pytest
from fastapi.testclient import TestClient

from app.database import DATA_DIR
from app.engine.graph import GraphValidationError, next_step, validate_graph
from app.main import app
from app.schemas import Workflow
from app.security import decrypt_secret


def sample_workflow() -> dict:
    """A small, role-agnostic workflow with explicit agent-to-agent mappings."""
    return {
        "schema_version": 1,
        "nodes": [
            {"id": "start", "kind": "start", "position": {"x": 0, "y": 0}, "config": {}},
            {
                "id": "planner", "kind": "agent", "position": {"x": 1, "y": 0},
                "config": {"provider": "mock", "input_mapping": {"task": "$run.requirement"}},
            },
            {
                "id": "builder", "kind": "agent", "position": {"x": 2, "y": 0},
                "config": {
                    "provider": "mock",
                    "input_mapping": {
                        "task": "$run.requirement",
                        "plan": "$nodes.planner.output.data",
                    },
                },
            },
            {
                "id": "reviewer", "kind": "agent", "position": {"x": 3, "y": 0},
                "config": {
                    "provider": "mock",
                    "input_mapping": {
                        "plan": "$nodes.planner.output.data",
                        "result": "$nodes.builder.output.data",
                    },
                },
            },
            {"id": "end", "kind": "end", "position": {"x": 4, "y": 0}, "config": {}},
        ],
        "edges": [
            {"id": "e1", "source": "start", "port": "next", "target": "planner"},
            {"id": "e2", "source": "planner", "port": "next", "target": "builder"},
            {"id": "e3", "source": "builder", "port": "next", "target": "reviewer"},
            {"id": "e4", "source": "reviewer", "port": "next", "target": "end"},
        ],
    }


def test_graph_uses_connections_and_accepts_ancestor_input_mappings():
    raw = sample_workflow()
    raw["nodes"].reverse()
    workflow = Workflow.model_validate(raw)
    validate_graph(workflow)
    assert next_step(workflow, "planner") == "builder"


def test_graph_rejects_missing_target_and_names_the_edge():
    raw = sample_workflow()
    raw["edges"][0]["target"] = "missing-node"
    with _raises_graph_error("e1"):
        validate_graph(Workflow.model_validate(raw))


def test_graph_rejects_mapping_from_a_non_ancestor():
    raw = sample_workflow()
    raw["nodes"][1]["config"]["input_mapping"] = {"future": "$nodes.reviewer.output.data"}
    with _raises_graph_error("上游节点"):
        validate_graph(Workflow.model_validate(raw))


def test_graph_rejects_secrets_inside_workflow_node_config():
    raw = sample_workflow()
    raw["nodes"][1]["config"]["api_key"] = "must-not-be-stored"
    with _raises_graph_error("凭证"):
        validate_graph(Workflow.model_validate(raw))

    raw = sample_workflow()
    raw["nodes"][1]["config"]["provider_options"] = [{"api-key": "nested-secret"}]
    with _raises_graph_error("凭证"):
        validate_graph(Workflow.model_validate(raw))


def test_graph_requires_saved_provider_and_model_for_openai_agent():
    raw = sample_workflow()
    raw["nodes"][1]["config"] = {"provider": "openai_compatible"}
    with _raises_graph_error("已保存的模型服务"):
        validate_graph(Workflow.model_validate(raw))


def test_model_provider_key_is_encrypted_and_used_by_agent(monkeypatch):
    import app.engine.agents as agents_module
    import app.routes_model_providers as provider_routes

    async def fake_discover(base_url: str, api_key: str) -> list[str]:
        assert base_url == "https://provider.example/v1"
        assert api_key == "test-secret-key-1234"
        return ["model-a", "model-b"]

    class FakeResponse:
        def raise_for_status(self):
            return None

        def json(self):
            return {"choices": [{"message": {"content": '{"answer":"ok"}'}}], "usage": {"total_tokens": 3}}

    class FakeAsyncClient:
        def __init__(self, **_kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return None

        async def post(self, url, *, headers, json):
            assert url == "https://provider.example/v1/chat/completions"
            assert headers["Authorization"] == "Bearer test-secret-key-1234"
            assert json["model"] == "model-a"
            return FakeResponse()

    monkeypatch.setattr(provider_routes, "fetch_model_ids", fake_discover)
    monkeypatch.setattr(agents_module.httpx, "AsyncClient", FakeAsyncClient)

    async def allow_test_destination(_base_url: str) -> None:
        return None

    monkeypatch.setattr(agents_module, "validate_provider_destination", allow_test_destination)
    key = "test-secret-key-1234"
    with TestClient(app) as client:
        discovered = client.post(
            "/api/model-providers/discover",
            json={"base_url": "https://provider.example/v1/", "api_key": key},
        )
        assert discovered.status_code == 200
        assert discovered.json() == {"models": ["model-a", "model-b"]}
        assert key not in discovered.text
        oversized_key = "z" * 4097
        invalid_key = client.post(
            "/api/model-providers/discover",
            json={"base_url": "https://provider.example/v1", "api_key": oversized_key},
        )
        assert invalid_key.status_code == 422
        assert oversized_key not in invalid_key.text

        created = client.post(
            "/api/model-providers",
            json={
                "name": "Test Provider",
                "base_url": "https://provider.example/v1",
                "api_key": key,
                "models": discovered.json()["models"],
            },
        )
        assert created.status_code == 201, created.text
        provider = created.json()
        assert provider["has_api_key"] is True
        assert provider["api_key_hint"] == "1234"
        assert "api_key" not in provider
        assert key not in created.text

        refreshed = client.post(f"/api/model-providers/{provider['id']}/refresh")
        assert refreshed.status_code == 200
        assert refreshed.json()["models"] == ["model-a", "model-b"]
        assert key not in refreshed.text

        with sqlite3.connect(DATA_DIR / "agentcanvas.db") as connection:
            encrypted_key = connection.execute(
                "SELECT api_key_encrypted FROM model_providers WHERE id = ?", (provider["id"],)
            ).fetchone()[0]
        assert key not in encrypted_key
        assert decrypt_secret(encrypted_key) == key

        workflow = {
            "schema_version": 1,
            "nodes": [
                {"id": "start", "kind": "start", "position": {"x": 0, "y": 0}, "config": {}},
                {
                    "id": "agent", "kind": "agent", "position": {"x": 1, "y": 0},
                    "config": {
                        "provider": "openai_compatible",
                        "model_provider_id": provider["id"],
                        "model_id": "model-a",
                        "input_mapping": {"task": "$run.requirement"},
                    },
                },
                {"id": "end", "kind": "end", "position": {"x": 2, "y": 0}, "config": {}},
            ],
            "edges": [
                {"id": "e1", "source": "start", "port": "next", "target": "agent"},
                {"id": "e2", "source": "agent", "port": "next", "target": "end"},
            ],
        }
        run_id = start_run(client, workflow)
        run = wait_for_status(client, run_id, "completed")
        agent_run = next(item for item in run["node_runs"] if item["node_id"] == "agent")
        assert agent_run["output"]["data"] == {"answer": "ok"}
        assert key not in str(run["snapshot"])
        assert key not in str(agent_run)

        updated = client.put(
            f"/api/model-providers/{provider['id']}",
            json={"name": "Renamed Provider", "base_url": "https://provider.example/v1", "models": ["model-a"]},
        )
        assert updated.status_code == 200
        assert updated.json()["name"] == "Renamed Provider"
        assert updated.json()["api_key_hint"] == "1234"
        deleted = client.delete(f"/api/model-providers/{provider['id']}")
        assert deleted.status_code == 204
        assert client.get("/api/model-providers").json()["items"] == []


@pytest.mark.asyncio
async def test_provider_destination_rejects_private_addresses_and_private_dns(monkeypatch):
    import app.provider_service as providers

    with pytest.raises(providers.ProviderServiceError, match="公网 IP"):
        await providers.validate_provider_destination("http://127.0.0.1/v1")
    with pytest.raises(providers.ProviderServiceError, match="本机"):
        await providers.validate_provider_destination("http://service.local/v1")

    private_record = (None, None, None, "", ("10.0.0.8", 443))
    monkeypatch.setattr(providers.socket, "getaddrinfo", lambda *_args: [private_record])
    with pytest.raises(providers.ProviderServiceError, match="公网 IP"):
        await providers.validate_provider_destination("https://provider.example/v1")


@pytest.mark.asyncio
async def test_model_discovery_caps_response_and_never_follows_redirects(monkeypatch):
    import app.provider_service as providers

    async def allow_test_destination(_base_url: str) -> None:
        return None

    monkeypatch.setattr(providers, "validate_provider_destination", allow_test_destination)

    class FakeResponse:
        def __init__(self, chunks):
            self.chunks = chunks
            self.headers = {"content-length": "2"}

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return None

        def raise_for_status(self):
            return None

        async def aiter_bytes(self):
            for chunk in self.chunks:
                yield chunk

    class FakeAsyncClient:
        def __init__(self, **kwargs):
            self.kwargs = kwargs

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return None

        def stream(self, method, url, *, headers, follow_redirects):
            assert method == "GET"
            assert url == "https://provider.example/v1/models"
            assert headers["Authorization"] == "Bearer synthetic-test-key"
            assert follow_redirects is False
            assert self.kwargs["timeout"].connect == 8
            return FakeResponse([b'{"data":[{"id":"model-x"}]}'])

    monkeypatch.setattr(providers.httpx, "AsyncClient", FakeAsyncClient)
    assert await providers.fetch_model_ids("https://provider.example/v1", "synthetic-test-key") == ["model-x"]

    class OversizedFakeAsyncClient(FakeAsyncClient):
        def stream(self, method, url, *, headers, follow_redirects):
            assert follow_redirects is False
            return FakeResponse([b"x" * (providers.MAX_MODEL_LIST_BYTES + 1)])

    monkeypatch.setattr(providers.httpx, "AsyncClient", OversizedFakeAsyncClient)
    with pytest.raises(providers.ProviderServiceError, match="2 MiB"):
        await providers.fetch_model_ids("https://provider.example/v1", "synthetic-test-key")


class _raises_graph_error:
    def __init__(self, text: str):
        self.text = text

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, traceback):
        assert exc_type is GraphValidationError
        assert self.text in str(exc)
        return True


def wait_for_status(client: TestClient, run_id: str, expected: str, timeout: float = 20) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        response = client.get(f"/api/runs/{run_id}")
        assert response.status_code == 200
        run = response.json()
        if run["status"] == expected:
            return run
        if run["status"] in {"completed", "manual", "rejected", "cancelled", "failed", "interrupted"} and run["status"] != expected:
            raise AssertionError(f"Run ended early as {run['status']}: {run['node_runs']}")
        time.sleep(0.04)
    raise AssertionError(f"Timed out waiting for run status {expected}")


def start_run(client: TestClient, workflow: dict | None = None) -> str:
    response = client.post(
        "/api/runs",
        json={"workflow": workflow or sample_workflow(), "name": "generic run", "requirement": "Plan a research report"},
    )
    assert response.status_code == 202, response.text
    return response.json()["id"]


def test_generic_agents_receive_mapped_outputs_and_use_uniform_envelopes():
    with TestClient(app) as client:
        run_id = start_run(client)
        run = wait_for_status(client, run_id, "completed")
        attempts = {item["node_id"]: item for item in run["node_runs"]}

        assert attempts["planner"]["input"]["mapped"]["task"] == "Plan a research report"
        assert attempts["builder"]["input"]["mapped"]["plan"] == attempts["planner"]["output"]["data"]
        assert attempts["reviewer"]["input"]["mapped"]["result"] == attempts["builder"]["output"]["data"]
        for item in attempts.values():
            assert set(item["output"]) == {"data", "meta"}
            assert item["error"] is None

        replay = client.get(f"/api/runs/{run_id}/events", headers={"Last-Event-ID": "1"})
        assert replay.status_code == 200
        assert "event: node.started" in replay.text
        assert "event: node.completed" in replay.text
        assert "event: run.completed" in replay.text


def test_condition_routes_using_a_mapped_json_value():
    workflow = {
        "schema_version": 1,
        "nodes": [
            {"id": "start", "kind": "start", "position": {"x": 0, "y": 0}, "config": {}},
            {
                "id": "agent", "kind": "agent", "position": {"x": 1, "y": 0},
                "config": {"provider": "mock", "mock_output": {"approved": True}},
            },
            {
                "id": "condition", "kind": "condition", "position": {"x": 2, "y": 0},
                "config": {
                    "input_mapping": {"approved": "$nodes.agent.output.data.approved"},
                    "condition_field": "approved", "condition_operator": "equals", "condition_value": True,
                },
            },
            {"id": "accepted", "kind": "end", "position": {"x": 3, "y": -1}, "config": {}},
            {"id": "rejected", "kind": "end", "position": {"x": 3, "y": 1}, "config": {}},
        ],
        "edges": [
            {"id": "e1", "source": "start", "port": "next", "target": "agent"},
            {"id": "e2", "source": "agent", "port": "next", "target": "condition"},
            {"id": "e3", "source": "condition", "port": "true", "target": "accepted"},
            {"id": "e4", "source": "condition", "port": "false", "target": "rejected"},
        ],
    }
    with TestClient(app) as client:
        run_id = start_run(client, workflow)
        run = wait_for_status(client, run_id, "completed")
        records = {item["node_id"]: item for item in run["node_runs"]}
        assert records["condition"]["output"]["data"]["passed"] is True
        assert records["accepted"]["status"] == "completed"
        assert "rejected" not in records


def test_mapping_runtime_error_is_saved_on_the_node_with_standard_shape():
    workflow = sample_workflow()
    workflow["nodes"][2]["config"]["input_mapping"]["plan"] = "$nodes.planner.output.data.missing"
    with TestClient(app) as client:
        run_id = start_run(client, workflow)
        run = wait_for_status(client, run_id, "failed")
        builder = next(item for item in run["node_runs"] if item["node_id"] == "builder")
        assert builder["status"] == "failed"
        assert set(builder["input"]) == {"run", "node", "upstream", "mapped"}
        assert builder["error"]["code"] == "AgentExecutionError"
        assert "输入映射路径不存在" in builder["error"]["message"]
        replay = client.get(f"/api/runs/{run_id}/events")
        assert "event: node.failed" in replay.text


def test_cancelled_approval_cannot_be_resumed_or_changed_back_to_success():
    workflow = {
        "schema_version": 1,
        "nodes": [
            {"id": "start", "kind": "start", "position": {"x": 0, "y": 0}, "config": {}},
            {"id": "approval", "kind": "approval", "position": {"x": 1, "y": 0}, "config": {}},
            {"id": "end", "kind": "end", "position": {"x": 2, "y": 0}, "config": {}},
        ],
        "edges": [
            {"id": "e1", "source": "start", "port": "next", "target": "approval"},
            {"id": "e2", "source": "approval", "port": "next", "target": "end"},
        ],
    }
    with TestClient(app) as client:
        run_id = start_run(client, workflow)
        wait_for_status(client, run_id, "waiting_approval")
        cancelled = client.post(f"/api/runs/{run_id}/cancel")
        assert cancelled.status_code == 200
        late_decision = client.post(f"/api/runs/{run_id}/decision", json={"decision": "approve"})
        assert late_decision.status_code == 409
        run = client.get(f"/api/runs/{run_id}").json()
        assert run["status"] == "cancelled"
        assert [item["node_id"] for item in run["node_runs"]] == ["start", "approval"]


def test_workflow_versions_are_persisted_and_run_snapshot_is_immutable():
    with TestClient(app) as client:
        graph = sample_workflow()
        first = client.post("/api/workflows", json={"id": "generic-demo", "name": "Generic", "graph": graph})
        assert first.status_code == 201
        graph["nodes"][0]["config"]["title"] = "Renamed start"
        second = client.post("/api/workflows", json={"id": "generic-demo", "name": "Generic", "graph": graph})
        assert second.json()["version"] == 2
        old = client.get("/api/workflows/generic-demo?version=1").json()
        assert old["graph"]["nodes"][0]["config"] == {}

        created = client.post("/api/runs", json={"workflow_id": "generic-demo", "version": 1})
        assert created.status_code == 202
        detail = client.get(f"/api/runs/{created.json()['id']}").json()
        assert detail["workflow_version"] == 1
        assert detail["snapshot"]["nodes"][0]["config"] == {}


def test_project_task_plan_uses_explicit_context_and_returns_reviewable_plan(monkeypatch):
    from app import project_tasks

    async def fake_call_model(provider_id, model_id, prompt, inputs):
        assert provider_id == "provider-1"
        assert model_id == "model-1"
        assert inputs["project_files"] == [{"path": "src/main.py", "content": "print('hi')"}]
        return {
            "summary": "Add a greeting",
            "tasks": [{"id": "task-1", "title": "Update greeting", "description": "Change the output", "files": ["src/main.py"]}],
        }

    monkeypatch.setattr(project_tasks, "_call_model", fake_call_model)
    with TestClient(app) as client:
        response = client.post("/api/project-tasks/plan", json={
            "provider_id": "provider-1", "model_id": "model-1", "requirement": "Say hello",
            "available_files": ["src/main.py", "src/helper.py"],
            "files": [{"path": "src/main.py", "content": "print('hi')"}],
        })
    assert response.status_code == 200
    assert response.json()["tasks"][0]["files"] == ["src/main.py"]


def test_project_task_plan_rejects_existing_path_outside_project_inventory(monkeypatch):
    from app import project_tasks

    async def fake_call_model(provider_id, model_id, prompt, inputs):
        return {
            "summary": "Edit a file",
            "tasks": [{"id": "task-1", "title": "Edit", "description": "Edit a file", "files": ["src/not-in-project.py"]}],
        }

    monkeypatch.setattr(project_tasks, "_call_model", fake_call_model)
    with TestClient(app) as client:
        response = client.post("/api/project-tasks/plan", json={
            "provider_id": "provider-1", "model_id": "model-1", "requirement": "Edit",
            "available_files": ["src/main.py"],
            "files": [{"path": "src/main.py", "content": "print('hi')"}],
        })
    assert response.status_code == 502


def test_project_task_plan_rejects_traversal_and_secret_files():
    with TestClient(app) as client:
        for path in ("../outside.py", ".env", "src/id_rsa", "config/client_secret.json", "C:/outside.py"):
            response = client.post("/api/project-tasks/plan", json={
                "provider_id": "provider-1", "model_id": "model-1", "requirement": "inspect",
                "files": [{"path": path, "content": "secret"}],
            })
            assert response.status_code == 422


def test_project_task_implementation_returns_diff_without_writing_files(monkeypatch):
    from app import project_tasks

    async def fake_call_model(provider_id, model_id, prompt, inputs):
        return {"changes": [{"path": "src/main.py", "content": "print('hello')\n"}]}

    monkeypatch.setattr(project_tasks, "_call_model", fake_call_model)
    with TestClient(app) as client:
        response = client.post("/api/project-tasks/implement-task", json={
            "provider_id": "provider-1", "model_id": "model-1", "requirement": "Say hello",
            "summary": "Add a greeting",
            "task": {"id": "task-1", "title": "Update greeting", "description": "Change the output", "files": ["src/main.py"]},
            "available_files": ["src/main.py"],
            "files": [{"path": "src/main.py", "content": "print('hi')\n"}],
        })
    assert response.status_code == 200
    change = response.json()["changes"][0]
    assert change["original_content"] == "print('hi')\n"
    assert change["proposed_content"] == "print('hello')\n"
    assert "-print('hi')" in change["diff"]


def test_project_task_implementation_can_propose_a_new_file(monkeypatch):
    from app import project_tasks

    async def fake_call_model(provider_id, model_id, prompt, inputs):
        assert inputs["project_files"] == []
        return {"changes": [{"path": "src/new_feature.py", "content": "def run():\n    return True\n"}]}

    monkeypatch.setattr(project_tasks, "_call_model", fake_call_model)
    with TestClient(app) as client:
        response = client.post("/api/project-tasks/implement-task", json={
            "provider_id": "provider-1", "model_id": "model-1", "requirement": "Add feature",
            "summary": "Add feature", "available_files": ["src/main.py"], "files": [],
            "task": {
                "id": "task-1", "title": "Create feature", "description": "Add a module",
                "files": [], "new_files": ["src/new_feature.py"],
            },
        })
    assert response.status_code == 200
    assert response.json()["changes"][0]["is_new"] is True


def test_project_task_implementation_rejects_new_path_that_already_exists():
    with TestClient(app) as client:
        response = client.post("/api/project-tasks/implement-task", json={
            "provider_id": "provider-1", "model_id": "model-1", "requirement": "Add feature",
            "summary": "Add feature", "available_files": ["src/main.py", "src/new.py"], "files": [],
            "task": {
                "id": "task-1", "title": "Create feature", "description": "Add a module",
                "files": [], "new_files": ["src/new.py"],
            },
        })
    assert response.status_code == 422


def test_project_task_review_returns_structured_findings_without_writing(monkeypatch):
    from app import project_tasks

    async def fake_call_model(provider_id, model_id, prompt, inputs):
        assert provider_id == "review-provider"
        assert model_id == "review-model"
        assert inputs["proposed_changes"][0]["proposed_content"] == "print('hello')\n"
        return {
            "verdict": "concerns",
            "summary": "输出已更新，但缺少覆盖空输入的测试。",
            "findings": [{
                "severity": "warning", "title": "缺少回归测试",
                "detail": "建议补充对该输出的断言。", "path": "src/main.py",
            }],
        }

    monkeypatch.setattr(project_tasks, "_call_model", fake_call_model)
    with TestClient(app) as client:
        response = client.post("/api/project-tasks/review", json={
            "provider_id": "review-provider", "model_id": "review-model",
            "requirement": "Say hello", "summary": "Add a greeting",
            "context_files": [{"path": "README.md", "content": "A small CLI project"}],
            "tasks": [{
                "id": "task-1", "title": "Update greeting", "description": "Change output",
                "files": ["src/main.py"], "new_files": [],
            }],
            "changes": [{
                "path": "src/main.py", "original_content": "print('hi')\n",
                "proposed_content": "print('hello')\n", "is_new": False,
            }],
        })

    assert response.status_code == 200
    assert response.json()["verdict"] == "concerns"
    assert response.json()["findings"][0]["path"] == "src/main.py"


def test_project_task_review_rejects_finding_for_unmodified_path(monkeypatch):
    from app import project_tasks

    async def fake_call_model(provider_id, model_id, prompt, inputs):
        return {
            "verdict": "changes_requested", "summary": "检查到问题。",
            "findings": [{
                "severity": "blocking", "title": "未知文件", "detail": "不在提案中的文件。",
                "path": "src/other.py",
            }],
        }

    monkeypatch.setattr(project_tasks, "_call_model", fake_call_model)
    with TestClient(app) as client:
        response = client.post("/api/project-tasks/review", json={
            "provider_id": "review-provider", "model_id": "review-model",
            "requirement": "Change output", "summary": "Update output", "context_files": [],
            "tasks": [{
                "id": "task-1", "title": "Update", "description": "Edit output",
                "files": ["src/main.py"], "new_files": [],
            }],
            "changes": [{
                "path": "src/main.py", "original_content": "old",
                "proposed_content": "new", "is_new": False,
            }],
        })

    assert response.status_code == 502


def test_project_task_plan_can_start_from_empty_text_file_inventory(monkeypatch):
    from app import project_tasks

    async def fake_call_model(provider_id, model_id, prompt, inputs):
        assert inputs["project_files"] == []
        return {
            "summary": "Create the initial module",
            "tasks": [{
                "id": "task-1", "title": "Create module", "description": "Add entry point",
                "files": [], "new_files": ["src/main.py"],
            }],
        }

    monkeypatch.setattr(project_tasks, "_call_model", fake_call_model)
    with TestClient(app) as client:
        response = client.post("/api/project-tasks/plan", json={
            "provider_id": "planner-provider", "model_id": "planner-model",
            "requirement": "Create a small Python entry point",
            "available_files": [], "files": [],
        })

    assert response.status_code == 200
    assert response.json()["tasks"][0]["new_files"] == ["src/main.py"]


def test_workflow_manager_can_list_versions_and_rename_without_creating_a_version():
    with TestClient(app) as client:
        graph = sample_workflow()
        first = client.post("/api/workflows", json={"id": "managed", "name": "Old name", "graph": graph})
        second = client.post("/api/workflows", json={"id": "managed", "name": "Old name", "graph": graph})
        assert first.status_code == 201
        assert second.json()["version"] == 2

        versions = client.get("/api/workflows/managed/versions")
        assert versions.status_code == 200
        assert [item["version"] for item in versions.json()["items"]] == [2, 1]

        renamed = client.patch("/api/workflows/managed", json={"name": "New name"})
        assert renamed.status_code == 200
        assert client.get("/api/workflows/managed").json()["name"] == "New name"
        assert client.get("/api/workflows/managed?version=1").json()["name"] == "New name"
        assert len(client.get("/api/workflows/managed/versions").json()["items"]) == 2
