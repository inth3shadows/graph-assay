# src/state.py
import contextvars

current = contextvars.ContextVar("current", default=None)
