// Types for widget.mjs. The format itself is docs/widgets.md.

export type SizeClass = "small" | "wide" | "tall" | "large";
export type Color = string | { light: string; dark: string };

/** A node: one type key (stack, text, ...) and its properties, any of them gated with wide:, tall: or large:. */
export type WidgetNode = { [key: string]: unknown };

export const CLASSES: SizeClass[];
export const ROOMS: Record<SizeClass, { min: [number, number]; preview: [number, number] }>;
export const MARGIN: number;
export const ICONS: string[];
export const ROLE_COLORS: Record<string, [string, string]>;
export const LIMITS: { nodes: number; depth: number; listRows: number; chartPoints: number; dots: number };

/** The tree as one class sees it: gated properties applied, nodes not shown there removed (null if the root isn't). */
export function resolveWidget(tree: WidgetNode, cls: SizeClass): WidgetNode | null;
/** Problems in the tree itself, as "path: message". */
export function validateWidget(tree: WidgetNode): string[];
export interface WidgetCheck {
  ok: boolean;
  /** "small: widget.children[1]: ..." */
  errors: string[];
  warnings: string[];
  notes: string[];
}
/** Validates, then lays the tree out in every class at its smallest room. */
export function checkWidget(tree: WidgetNode, opts?: { classes?: SizeClass[] }): WidgetCheck;
/** A picture of one class, from the same layout. */
export function widgetSvg(tree: WidgetNode, cls: SizeClass, opts?: { dark?: boolean; room?: [number, number] }): string;
/** A timer's time in ms, or null if the phone couldn't read it. */
export function timerTime(v: unknown): number | null;
export function parsePath(d: string): (string | number)[][] | null;
export function textWidth(s: string, size: number, weight?: string, mono?: boolean): number;
export function contrast(a: string, b: string): number;
