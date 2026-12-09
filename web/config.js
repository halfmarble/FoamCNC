// Page-wide settings for the browser foam CNC app.
//
// PARK: while true the app never reaches a real machine. makeTransport(kind) in webserial.js, the ONE place a
// transport is made, returns only the simulator and never reads navigator.serial (no requestPort, no getPorts,
// no connect listener). Set PARK to false only on a machine you have checked; see docs/safety.md.
export const PARK = true;
