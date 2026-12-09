package a;

public class CommandLine {
    public static Builder builder() { return new Builder(); }

    public static final class Builder {
        public CommandLine get() { return new CommandLine(); }
    }
}
