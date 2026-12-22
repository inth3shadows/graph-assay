def is_ready(job):
    return job["size"] > 0


def is_old(job):
    return job.get("age", 0) > 30
