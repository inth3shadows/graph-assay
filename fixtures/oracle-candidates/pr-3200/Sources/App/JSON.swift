enum CompleteJSON {
    indirect enum Value {
        case object([Int]), array([Value]), boolean(Bool), null
    }
    static func make() { _ = Value.boolean(true) }
}

enum Method {
    case put, delete
}

enum Single {
    case only(Int)
}
