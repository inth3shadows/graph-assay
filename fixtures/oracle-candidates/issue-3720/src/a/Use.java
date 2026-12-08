// src/a/Use.java
package a;

public class Use {
    void plain(boolean b) { Check.isTrue(b, "plain message"); }
    void paren(boolean b) { Check.isTrue(b, "message (with a parenthesis"); }
    void open(boolean b) { Check.isTrue(b, "needs a ( here"); }
    void charLiteral(boolean b) { Check.isTrue(b != ('(' == 'x'), "char literal"); }
}
