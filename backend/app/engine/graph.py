"""对用户可编辑的有向图做安全校验，并只根据连线寻找下一个节点。

画布坐标不会参与执行顺序。普通流程必须是 DAG；唯一允许的循环由 retry
节点显式创建，调度时再用每次运行独立的计数器限制循环次数。
"""

from collections import defaultdict, deque

from app.schemas import Edge, Workflow


class GraphValidationError(ValueError):
    """包含一组可直接展示给画布用户的工作流规则错误。"""

    def __init__(self, errors: list[str]):
        self.errors = errors
        super().__init__("；".join(errors))


def validate_graph(workflow: Workflow) -> None:
    """拒绝引用错误、歧义出口、不可达节点和非受控循环。"""
    errors: list[str] = []
    nodes = {node.id: node for node in workflow.nodes}
    if len(nodes) != len(workflow.nodes):
        errors.append("节点 ID 不能重复")
    edge_ids = [edge.id for edge in workflow.edges]
    if len(set(edge_ids)) != len(edge_ids):
        errors.append("连线 ID 不能重复")

    starts = [node for node in workflow.nodes if node.kind == "start"]
    ends = [node for node in workflow.nodes if node.kind == "end"]
    if len(starts) != 1:
        errors.append("工作流需要且只能有一个开始节点")
    if not ends:
        errors.append("工作流至少需要一个交付节点")

    outgoing: dict[str, list[Edge]] = defaultdict(list)
    incoming: dict[str, list[Edge]] = defaultdict(list)
    edge_keys: set[tuple[str, str, str]] = set()
    for edge in workflow.edges:
        source = nodes.get(edge.source)
        target = nodes.get(edge.target)
        if source is None or target is None:
            missing = edge.source if source is None else edge.target
            errors.append(f"连线 {edge.id} 引用了不存在的节点 {missing}")
            continue
        if edge.source == edge.target:
            errors.append(f"连线 {edge.id} 不能连接节点自身")
        key = (edge.source, edge.port, edge.target)
        if key in edge_keys:
            errors.append(f"连线 {edge.id} 与其他连线重复")
        edge_keys.add(key)

        valid_port = (
            edge.port in {"true", "false"}
            if source.kind == "condition"
            else edge.port == "next" and source.kind != "end"
        )
        if not valid_port:
            errors.append(f"节点 {source.id} 的出口 {edge.port} 无效")
        outgoing[edge.source].append(edge)
        incoming[edge.target].append(edge)

    for node in workflow.nodes:
        if node.kind == "start" and incoming[node.id]:
            errors.append(f"开始节点 {node.id} 不能有输入连线")
        if node.kind != "start" and not incoming[node.id]:
            errors.append(f"节点 {node.id} 没有上游输入")
        if node.kind == "condition":
            ports = {edge.port for edge in outgoing[node.id]}
            for required in ("true", "false"):
                if required not in ports:
                    errors.append(f"判断节点 {node.id} 缺少 {required} 出口")
        elif node.kind != "end" and not outgoing[node.id]:
            errors.append(f"节点 {node.id} 没有后续出口")

    for source_id, edges in outgoing.items():
        ports = [edge.port for edge in edges]
        if len(ports) != len(set(ports)):
            errors.append(f"节点 {source_id} 的同一出口连接了多条连线")

    # 输入映射只能读取运行输入或当前节点的上游结果，避免隐式前向依赖。
    for node in workflow.nodes:
        if _contains_inline_secret(node.config):
            errors.append(f"节点 {node.id} 不能把凭证写入工作流配置，请使用已保存的模型服务")
        if node.kind == "agent":
            provider = node.config.get("provider", "mock")
            if not isinstance(provider, str) or provider not in {"mock", "openai_compatible"}:
                errors.append(f"Agent 节点 {node.id} 的 Provider 不受支持")
            provider_id = node.config.get("model_provider_id")
            if provider == "openai_compatible" and (
                not isinstance(provider_id, str) or not provider_id.strip() or len(provider_id) > 36
            ):
                errors.append(f"Agent 节点 {node.id} 需要选择一个已保存的模型服务")
            model_id = node.config.get("model_id")
            if model_id is not None and (not isinstance(model_id, str) or len(model_id) > 200):
                errors.append(f"Agent 节点 {node.id} 的 model_id 必须是 200 字符以内的模型名称")
            if provider == "openai_compatible" and (not isinstance(model_id, str) or not model_id.strip()):
                errors.append(f"Agent 节点 {node.id} 需要选择一个模型")
            prompt = node.config.get("prompt")
            if prompt is not None and (not isinstance(prompt, str) or len(prompt) > 12000):
                errors.append(f"Agent 节点 {node.id} 的 prompt 必须是 12000 字符以内的文本")
            temperature = node.config.get("temperature", 0.2)
            if (
                isinstance(temperature, bool)
                or not isinstance(temperature, (int, float))
                or not 0 <= temperature <= 2
            ):
                errors.append(f"Agent 节点 {node.id} 的 temperature 必须在 0 到 2 之间")
        mapping = node.config.get("input_mapping", {})
        if not isinstance(mapping, dict):
            errors.append(f"节点 {node.id} 的 input_mapping 必须是对象")
            continue
        if node.kind == "condition":
            operator = node.config.get("condition_operator", "equals")
            if not isinstance(operator, str) or operator not in {"equals", "not_equals", "truthy", "contains"}:
                errors.append(f"判断节点 {node.id} 的 condition_operator 不受支持")
            field = node.config.get("condition_field", "value")
            if not isinstance(field, str) or not field.strip():
                errors.append(f"判断节点 {node.id} 的 condition_field 不能为空")
        if node.kind == "browser_test" and "proposal" not in mapping:
            errors.append(f"浏览器测试节点 {node.id} 需要映射 proposal 输入")
        if node.kind == "project_apply" and "changes" not in mapping:
            errors.append(f"项目文件写回节点 {node.id} 需要映射 changes 输入")
        ancestors = _walk([node.id], incoming, reverse=True) - {node.id}
        for input_name, source in mapping.items():
            if not isinstance(input_name, str) or not input_name.strip():
                errors.append(f"节点 {node.id} 的输入映射名称不能为空")
                continue
            if not isinstance(source, str):
                errors.append(f"节点 {node.id} 的输入映射 {input_name} 必须是路径字符串")
                continue
            parts = source.removeprefix("$").split(".")
            if len(parts) == 2 and parts[0] == "run" and parts[1] in {"id", "requirement", "project_files"}:
                continue
            if len(parts) >= 4 and parts[0] == "nodes" and parts[2] in {"input", "output"}:
                source_node = parts[1]
                if source_node not in nodes:
                    errors.append(f"节点 {node.id} 的映射引用了不存在的节点 {source_node}")
                elif source_node not in ancestors:
                    errors.append(f"节点 {node.id} 只能映射自身上游节点的结果：{source_node}")
                continue
            errors.append(
                f"节点 {node.id} 的映射路径 {source} 无效；请使用 $run.requirement 或 $nodes.<节点ID>.output.data"
            )

    # retry 入边只能来自 condition 的失败出口，出边必须回到可执行的 Agent。
    for node in workflow.nodes:
        if node.kind != "retry":
            continue
        for edge in incoming[node.id]:
            source = nodes.get(edge.source)
            if source is not None and (source.kind != "condition" or edge.port != "false"):
                errors.append(f"重试节点 {node.id} 只能接收判断节点的 false 出口")
        for edge in outgoing[node.id]:
            target = nodes.get(edge.target)
            if target is not None and target.kind != "agent":
                errors.append(f"重试节点 {node.id} 必须回到 AI Agent")
        if len(outgoing[node.id]) > 1:
            errors.append(f"重试节点 {node.id} 只能有一个 next 出口")
        limit = node.config.get("max_retries", 0)
        if not isinstance(limit, int) or isinstance(limit, bool) or not 0 <= limit <= 5:
            errors.append(f"重试节点 {node.id} 的 max_retries 必须是 0 到 5 的整数")

    if starts:
        reachable = _walk([starts[0].id], outgoing)
        for node in workflow.nodes:
            if node.id not in reachable:
                errors.append(f"节点 {node.id} 无法从开始节点到达")
        can_reach_end = _walk([node.id for node in ends], incoming, reverse=True)
        for node in workflow.nodes:
            if node.id not in can_reach_end:
                errors.append(f"节点 {node.id} 无法到达交付节点")

    # 删除 retry 出边后必须无环，因此所有循环都必然经过受预算控制的 retry 节点。
    if _has_cycle(workflow):
        errors.append("工作流包含不受有限重试节点控制的循环")

    if errors:
        raise GraphValidationError(list(dict.fromkeys(errors)))


def next_step(workflow: Workflow, current_node_id: str, output_port: str = "next") -> str | None:
    """按 source 与出口查找唯一后继；绝不按节点数组顺序猜测。"""
    matches = [
        edge.target
        for edge in workflow.edges
        if edge.source == current_node_id and edge.port == output_port
    ]
    if len(matches) > 1:
        raise GraphValidationError(
            [f"节点 {current_node_id} 的出口 {output_port} 对应多条连线"]
        )
    return matches[0] if matches else None


def _walk(
    initial: list[str],
    adjacency: dict[str, list[Edge]],
    *,
    reverse: bool = False,
) -> set[str]:
    visited = set(initial)
    queue = deque(initial)
    while queue:
        current = queue.popleft()
        for edge in adjacency.get(current, []):
            neighbor = edge.source if reverse else edge.target
            if neighbor not in visited:
                visited.add(neighbor)
                queue.append(neighbor)
    return visited


def _contains_inline_secret(value: object) -> bool:
    """递归检查节点配置，避免把密钥藏进嵌套对象或改用连字符命名。"""
    if isinstance(value, dict):
        sensitive_names = {"apikey", "secret", "accesstoken", "authorization", "credential", "clientsecret"}
        for key, nested in value.items():
            normalized = str(key).lower().replace("_", "").replace("-", "")
            if normalized in sensitive_names or _contains_inline_secret(nested):
                return True
    elif isinstance(value, list):
        return any(_contains_inline_secret(item) for item in value)
    return False


def _has_cycle(workflow: Workflow) -> bool:
    nodes = {node.id: node for node in workflow.nodes}
    adjacency: dict[str, list[str]] = defaultdict(list)
    indegree = {node.id: 0 for node in workflow.nodes}
    for edge in workflow.edges:
        if nodes.get(edge.source) and nodes[edge.source].kind == "retry":
            continue
        if edge.source not in nodes or edge.target not in nodes:
            continue
        adjacency[edge.source].append(edge.target)
        indegree[edge.target] += 1
    queue = deque(node_id for node_id, degree in indegree.items() if degree == 0)
    visited = 0
    while queue:
        current = queue.popleft()
        visited += 1
        for target in adjacency[current]:
            indegree[target] -= 1
            if indegree[target] == 0:
                queue.append(target)
    return visited != len(nodes)
