// src/a/Use.java
package a;

public class Use {
    String noArgument(Doc d) { return d.text().toString(); }
    Doc oneArgument(Doc d) { return d.text("x"); }
    String inherited(Plain p) { return p.text(); }
}
