struct ProjectType {
    var n: Int = 0
}

private struct TopKHeap {
    var items: [Int] = []
    func sorted() -> [Int] { return items }
}

func useHeapLocal() -> [Int] {
    var heap = TopKHeap()
    return heap.sorted()
}

struct Bag {
    func map(_ f: (Int) -> Int) -> [Int] { return [] }
    func filter(_ f: (Int) -> Bool) -> [Int] { return [] }
    func contains(_ x: Int) -> Bool { return false }
}
