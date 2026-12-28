package u;

import m.Doc;

public class Use {
    static String noArgument(Doc d) { return d.text(); }
    static Doc oneArgument(Doc d) { return d.text("x"); }
    static String inherited(Doc d) { return d.other(); }
    public static void main(String[] a) { System.out.println(noArgument(new Doc())); }
}
