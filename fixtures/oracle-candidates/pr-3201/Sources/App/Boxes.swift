enum Left { enum Box {} }
enum Right { enum Box {} }
extension Left.Box {
    class Base {}
}
extension Right.Box {
    class Base {}
}
class FromRight: Right.Box.Base {}
class FromLeft: Left.Box.Base {}
