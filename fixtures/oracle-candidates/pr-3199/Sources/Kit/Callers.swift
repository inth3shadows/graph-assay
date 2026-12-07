struct Holder {
    var items: [Int] = []

    func localTyped() -> [Int] { let arr: [Int] = [3, 1]; return arr.sorted() }
    func localInferred() -> [Int] { let arr = [3, 1]; return arr.sorted() }
    func param(_ arr: [Int]) -> [Int] { return arr.sorted() }
    func property() -> [Int] { return items.sorted() }
    func untypedLet(_ foo: Holder) -> [Int] { let x = foo.items; return x.sorted() }
    func mapChain(_ values: [Int]) -> [Int] { return values.map { $0 * 2 }.sorted() }
    func projectTypeNoSorted(_ p: ProjectType) -> [Int] { return p.sorted() }
    func arrayMap(_ xs: [Int]) -> [Int] { return xs.map { $0 } }
    func arrayFilter(_ xs: [Int]) -> [Int] { return xs.filter { $0 > 1 } }
    func arrayContains(_ xs: [Int]) -> Bool { return xs.contains(1) }
    func bagMap() -> [Int] { let bag = Bag(); return bag.map { $0 + 1 } }
}
