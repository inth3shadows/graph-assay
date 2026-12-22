from query import Query


def newest(table):
    rows = (
        Query(table)
        .where("active", True)
        .order_by("created")
    )
    return rows.all()


newest([{"active": True, "created": 2}, {"active": True, "created": 1}])
