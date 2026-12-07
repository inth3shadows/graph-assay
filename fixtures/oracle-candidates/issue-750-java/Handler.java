public class Handler {
    private NewDetailsDirector newDetailsDirector;

    public void handle(Object req) {
        newDetailsDirector.initContext(req).schedule();
    }
}
