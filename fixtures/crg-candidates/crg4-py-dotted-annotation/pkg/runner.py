import asyncio

import pkg.shapes


class Task:
    def cancel(self):
        return None


def stop(task: asyncio.Task):
    return task.cancel()


def stop_shape(task: pkg.shapes.Task):
    return task.cancel()
