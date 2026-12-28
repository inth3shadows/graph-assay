public class Use {
    static String noArgument(Doc d) { return d.text(); }
    static Doc oneArgument(Doc d) { return d.text("x"); }
    public static void main(String[] a) { System.out.println(noArgument(new Doc())); }
}
