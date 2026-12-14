// Page-wide settings for the browser foam CNC app.
//
// PARK: while true the app never reaches a real machine unless the page asks for one (opts.real), which app.js does
// only in a working copy with web/local.js (see docs/safety.md). makeTransport(kind) in webserial.js, the ONE place a
// transport is made, returns only the simulator and never reads navigator.serial (no requestPort, no getPorts,
// no connect listener) otherwise. The hosted build keeps PARK true; see docs/safety.md.
export const PARK = true;
