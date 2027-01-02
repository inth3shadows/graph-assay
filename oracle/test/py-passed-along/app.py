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


def two_kinds_of_value(x, factory):
    return [Cfg, x or Cfg]


def value_and_call(x, factory):
    return x if isinstance(x, Cfg) else Cfg(x)
