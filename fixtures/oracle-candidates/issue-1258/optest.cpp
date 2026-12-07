struct V {
    int x;
    V operator+(const V& o) const { return V{x + o.x}; }
    V operator[](int i) const { return V{x + i}; }
    int get() const { return x; }
};
int plainCaller(const V& a)             { return a.get(); }  // edge present (control)
V   infixCaller(const V& a, const V& b) { return a + b; }    // no edge to operator+
V   subscriptCaller(const V& a)         { return a[3]; }     // no edge to operator[]
