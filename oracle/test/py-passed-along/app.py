import models
import others
from models import Cfg, Meta


def invoke(f):
    return f


def raises(f):
    return f


def in_if(x, factory):
    if isinstance(x, Cfg):
        return 1


def in_with(x, factory):
    with raises(Cfg):
        return 1


def in_with_as(x, factory):
    with raises(Cfg) as e:
        return e


def dotted(x, factory):
    with raises(models.Cfg) as e:
        return e


def dotted_2(x, factory):
    with raises(models.Cfg) as e:
        return e


def before_and(x, factory):
    return isinstance(x, Cfg) and x


def before_for_if(x, factory):
    return [p for p in x if isinstance(p, Cfg) if p]


def before_dot(x, factory):
    return invoke(Cfg).output


def before_index(x, factory):
    return invoke(Cfg)[0]


def compared(x, factory):
    return repr(Cfg) == x


def behind_or(x, factory):
    y = x or Cfg
    return y


def as_base(x, factory):
    class C(Cfg):
        pass
    return C


def annotated(x, factory):
    def g(y: Cfg):
        return y
    return g


def returned(x, factory):
    def g() -> Cfg:
        return x
    return g


def caught(x, factory):
    try:
        return x
    except Cfg:
        return 1


def in_brackets_over_lines(x, factory):
    y = invoke(
        x or Cfg
    )
    return y


def raise_argument(x, factory):
    raise KeyError(x or Cfg)


def raise_argument_over_lines(x, factory):
    raise KeyError(
        x or Cfg
    )


def after_raise_statement(x, factory):
    if x: raise KeyError; y = x or Cfg


def after_raise_line(x, factory):
    if x:
        raise KeyError
    y = x or Cfg
    return y


def after_closed_raise(x, factory):
    if x:
        raise (
            KeyError(1)
        )
    if isinstance(x, Cfg):
        return 1


def condition_in_raise(x, factory):
    raise (
        KeyError
        if isinstance(x, Cfg)
        else x
    )


def raise_ten_lines_above(x, factory):
    raise (
        # note
        # note
        # note
        # note
        # note
        # note
        # note
        # note
        # note
        x if x else Cfg)


def raise_eleven_lines_above(x, factory):
    raise (
        # note
        # note
        # note
        # note
        # note
        # note
        # note
        # note
        # note
        # note
        x if x else Cfg)


def raise_item(x, factory):
    raise x[x or Cfg]


def raise_from_a_dict(x, factory):
    raise {1: x or Cfg}[1]


def before_a_longer_word(x, factory):
    y = x or Cfg
    iffy = y
    return iffy


def called_reraise(x, factory):
    return reraise(x if x else Cfg)


def called_raise_(x, factory):
    raise_ = x
    return raise_ or Cfg


def metaclass_in_a_longer_word(x, factory):
    return build(a_metaclass=Cfg) == x


def inside_a_word(x, factory):
    return repr(models.Cfg) == x


def behind_a_metaclass(x, factory):
    class C(metaclass=Meta): y = x or Cfg
    return C


def beside_a_metaclass(x, factory):
    class C(metaclass=Meta, a=x or Cfg):
        pass
    return C


def multiplied(x, factory):
    return x @ Cfg == 1


def grouped_in_a_call(x, factory):
    return isinstance(x, (x or Cfg)) and x


def raise_called_group(x, factory):
    raise (KeyError if x else OSError)(Cfg == x)


def decorator_argument(x, factory):
    @invoke(x or Cfg)
    def g():
        return x
    return g


def decorator_in_brackets(x, factory):
    @(x or Cfg)
    def g():
        return x
    return g


def group_goes_on(x, factory):
    return ((x or Cfg) if x else x)(1)


def raised_in_a_group(x, factory):
    raise x if x else (x or Cfg)


def raised_behind_a_call(x, factory):
    raise x.get(
        1,
    ) or Cfg


def raised_from_far_below(x, factory):
    raise KeyError(
        # note
        # note
        # note
        # note
        # note
        # note
        # note
        # note
        # note
        # note
        # note
    ) from models.Cfg


def behind_an_index(x, factory):
    return x[0](x or Cfg) and x


def behind_a_word_with_an_accent(x, factory):
    éor = x
    return éor(x or Cfg) and x


def call_opened_far_above(x, factory):
    return invoke(
        # note
        # note
        # note
        # note
        # note
        # note
        # note
        # note
        # note
        # note
        # note
        x or Cfg) and x


def raised_behind_a_metaclass(x, factory):
    raise x(metaclass=x) or Cfg


def raised_behind_yield_from(x, factory):
    raise x((yield from x)) or Cfg


def raised_group_behind_a_metaclass(x, factory):
    raise (x(a=1, metaclass=x, b=2) if x else Cfg)


def two_metaclasses(x, factory):
    class C(metaclass=x(metaclass=x) or Meta):
        pass
    return C


def raised_from_a_group(x, factory):
    raise KeyError() from (x if x else Cfg)


def metaclass_either(x, factory):
    class C(metaclass=x or Meta):
        pass
    return C


def metaclass_on_the_next_line(x, factory):
    class C(x, metaclass=
            Meta):
        pass
    return C


def raised(x, factory):
    if x: raise Cfg


def raised_dotted(x, factory):
    if x: raise models.Cfg


def raised_either(x, factory):
    raise (x if x else Cfg)


def raised_over_lines(x, factory):
    raise (
        KeyError
        if x
        else Cfg
    )


def raised_behind_backslash(x, factory):
    raise x or \
        x if x else Cfg


def raised_from(x, factory):
    raise KeyError() from Cfg


def raised_from_dotted(x, factory):
    raise KeyError(
        1
    ) from models.Cfg


def with_metaclass(x, factory):
    class C(metaclass=Meta):
        pass
    return C


def base_call(x, factory):
    Cfg.__init__(x)


def subscripted(x, factory):
    return Cfg[int](1)


def either_called(x, factory):
    return (Cfg or x)(1)


def both_called(x, factory):
    return (Cfg and x)(1)


def chosen_called(x, factory):
    return (Cfg if x else x)(1)


def in_parentheses(x, factory):
    return (Cfg)(1)


def call_on_a_later_line(x, factory):
    return (x or Cfg  # note
            # note
            )(1)


def call_behind_backslash(x, factory):
    return Cfg \
        (1)


def in_f_string(x, factory):
    return f"{invoke(Cfg).x}"


def annotated_and_called(x, factory):
    y: Cfg = models.Cfg(x)
    return y


def annotated_and_called_no_column(x, factory):
    y: Cfg = models.Cfg(x)
    return y


def annotated_and_called_3(x, factory):
    y: Cfg = models.Cfg(x)
    return y


def by_another_name(x, factory):
    made: Cfg = factory(x)
    return made


def by_another_name_no_column(x, factory):
    made: Cfg = factory(x)
    return made


def checked_and_called(x, factory):
    return x if isinstance(x, Cfg) else models.Cfg(x)


def checked_and_called_no_column(x, factory):
    return x if isinstance(x, Cfg) else models.Cfg(x)


def checked_and_called_3(x, factory):
    return x if isinstance(x, Cfg) else models.Cfg(x)


def checked_and_called_4(x, factory):
    return x if isinstance(x, Cfg) else models.Cfg(x)


def called_further_down(x, factory):
    y: Cfg = (factory(1)
              .Cfg(1))
    return y


def called_further_down_no_column(x, factory):
    y: Cfg = (factory(1)
              .Cfg(1))
    return y


def only_mentioned_without_column(x, factory):
    if isinstance(x, Cfg):
        return 1


def only_mentioned_without_column_2(x, factory):
    if isinstance(x, Cfg):
        return 1


def at_the_line_start_no_column(x, factory):
    y = (x or
Cfg) == x
    return y


def another_class(x, factory):
    return {x or Cfg: others.Cfg}


def two_values(x, factory):
    return isinstance(x, Cfg) and issubclass(x, Cfg) and x


def behind_each_keyword(x, factory):
    y = x and (x or Cfg)[1](1)
    y = x or (x or Cfg)[2](1)
    y = not (x or Cfg)[3](1)
    y = x in (x or Cfg)[4](1)
    y = x is (x or Cfg)[5](1)
    y = x if (x or Cfg)[6](1) else x
    y = x if x else (x or Cfg)[8](1)
    assert (x or Cfg)[9](1)
    if (x or Cfg)[10](1): pass
    elif (x or Cfg)[11](1): pass
    while (x or Cfg)[12](1): pass
    with (x or Cfg)[13](1): pass
    try: yield (x or Cfg)[14](1)
    except (x or Cfg)[15](1): pass
    async def g(): await (x or Cfg)[16](1)
    return (x or Cfg)[17](1)


def two_kinds_of_value(x, factory):
    return [Cfg, x or Cfg]


def value_and_call(x, factory):
    return x if isinstance(x, Cfg) else Cfg(x)


def at_the_end_of_the_file(x, factory):
    return x or Cfg
