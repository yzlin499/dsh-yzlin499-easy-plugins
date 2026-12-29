/**
 * Host half of `dsh-ime-compat`: empty on purpose.
 * Every behavior lives in the browser client (`client.js`); this module only
 * satisfies the bundle contract that the inserted Loader row has a Host entry.
 */
export const name = 'ime-compat'

export function apply() {}
