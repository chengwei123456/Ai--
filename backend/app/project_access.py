"""Path validation for files inside a user-authorized workflow directory."""


def validate_workspace_path(value: str) -> str:
    path = value.strip().replace("\\", "/")
    parts = path.split("/")
    if (
        not path
        or path.startswith("/")
        or ":" in path
        or any(ord(character) < 32 for character in path)
        or any(not part or part in {".", ".."} for part in parts)
    ):
        raise ValueError(f"无效的项目相对路径：{value}")
    return path
