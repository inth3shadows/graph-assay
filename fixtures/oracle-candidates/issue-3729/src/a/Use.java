package a;

public class Use {
    Option direct() { return Option.builder("a").get(); }
    Option local() { Option.Builder b = Option.builder("a"); return b.get(); }
}
