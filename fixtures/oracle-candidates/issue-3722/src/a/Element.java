// src/a/Element.java
package a;

import c.Eval;

public class Element {
    Object byEval(String key) { return new Eval.Attribute(key); }
    Object byOwn(String key) { return new Attribute(key); }
}
