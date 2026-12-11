"""
TerraGuard AI - root entry point.

The API lives in the ``backend`` package (backend/main.py uses package-relative imports).
This one-line shim lets you start the whole app from the project root with:

    uvicorn main:app --reload

(``uvicorn backend.main:app --reload`` works as well.)
"""
from backend.main import app  # noqa: F401

__all__ = ["app"]
