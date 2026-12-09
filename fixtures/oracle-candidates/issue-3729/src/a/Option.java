package a;

public class Option {
    public static Builder builder(String name) { return new Builder(); }

    public static final class Builder {
        public Builder hasArg() { return this; }
        public Option get() { return new Option(); }
    }
}
