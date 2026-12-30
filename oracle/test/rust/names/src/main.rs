use names::{other, *};
fn main() {
    let all = [
        plain(),
        both(),
        wraps_the_outer(),
        two_blocks(true),
        two_blocks(false),
        walk(2),
        local_type(),
        other_local_type(),
        uses_made(),
        uses_one_of_a_macro(),
        uses_twin(),
        outer(),
        derived(),
        written_default(),
        derived_default(),
        shared_file(),
        written_file(),
        other::from_another_file(),
        other::a_local_one_elsewhere(),
        other::one_in_a_block(),
        other::of_a_macro(),
        other::past_the_hidden_ones(),
        around(),
        platform(),
        behind_cfg(None),
        FOUR,
        *LAZY,
    ];
    assert!(all.len() > 0);
}
