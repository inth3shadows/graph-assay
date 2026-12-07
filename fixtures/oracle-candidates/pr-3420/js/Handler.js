/** @flow */
export type Handler = {
  dispatch: (Event => mixed) | null,
};

function afterTheType() {}
