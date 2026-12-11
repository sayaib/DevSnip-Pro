"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.boolean = exports.list = exports.number = exports.string = exports.rows = exports.object = void 0;
function object(value) {
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
exports.object = object;
function rows(value) {
    return Array.isArray(value) ? value.map(object) : [];
}
exports.rows = rows;
function string(value) {
    return typeof value === "string" && value.length ? value : undefined;
}
exports.string = string;
function number(value) {
    if (typeof value === "number")
        return Number.isFinite(value) && value >= 0 ? value : undefined;
    if (typeof value === "string" && /^\d+(\.\d+)?(e[+-]?\d+)?$/i.test(value))
        return number(Number(value));
    return undefined;
}
exports.number = number;
function list(value) {
    return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}
exports.list = list;
function boolean(value) {
    return typeof value === "boolean" ? value : undefined;
}
exports.boolean = boolean;
//# sourceMappingURL=values.js.map