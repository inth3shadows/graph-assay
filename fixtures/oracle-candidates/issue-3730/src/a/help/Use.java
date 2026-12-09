package a.help;

public class Use {
    void inherited(HelpFormatter f) { f.printHelp("x", true); }
    void own(HelpFormatter f) { f.render(); }
}
