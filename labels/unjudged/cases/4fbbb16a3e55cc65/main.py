from pipeline import Upper, run

upper = Upper()
out = run(upper, ["a", "b"])
print(out)
