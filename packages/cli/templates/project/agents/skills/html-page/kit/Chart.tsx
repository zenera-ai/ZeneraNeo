import { useEffect, useRef } from 'react';
import { fmt } from './format.ts';
import { useDarkMode } from './hooks.ts';

/** An ECharts option object: https://echarts.apache.org/en/option.html */
export type ChartOption = Record<string, any>;

/** What a click on a bar, point or slice gives: `name` is its category. */
export interface ChartEvent {
    name: string;
    value: unknown;
    seriesName?: string;
    dataIndex: number;
    data: unknown;
    [key: string]: unknown;
}

interface EChart {
    setOption(option: ChartOption, notMerge?: boolean): void;
    resize(): void;
    dispose(): void;
    on(event: string, handler: (event: ChartEvent) => void): void;
}

// Loaded from the CDN by the page's html; the build adds it when a page uses Chart.
declare const echarts: { init(el: HTMLElement, theme?: string | null): EChart };

const BASE: ChartOption = {
    backgroundColor: 'transparent',
    tooltip: { trigger: 'axis', confine: true },
    grid: { left: 8, right: 16, top: 32, bottom: 8, containLabel: true },
};

// ---- The kit's look for charts: the series palette, soft axes, gradient bars and areas ----

interface Palette {
    colors: string[];
    card: string;
    line: string;
    muted: string;
    fg: string;
}

const HEX = /^#[0-9a-f]{6}$/i;
const channel = (hex: string, at: number) => parseInt(hex.slice(at, at + 2), 16);

/** `a` blended towards `b` by `t` (0 is a, 1 is b); a canvas cannot read color-mix(). */
function mix(a: string, b: string, t: number): string {
    const parts = [1, 3, 5].map((at) =>
        Math.round(channel(a, at) * (1 - t) + channel(b, at) * t)
            .toString(16)
            .padStart(2, '0'),
    );
    return '#' + parts.join('');
}

/** The theme's variables as the page shows them now (light or dark); null if not plain hex. */
function readPalette(): Palette | null {
    if (typeof document === 'undefined') return null;
    const css = getComputedStyle(document.documentElement);
    const get = (name: string) => css.getPropertyValue(name).trim();
    const colors = [1, 2, 3, 4, 5, 6].map((n) => get(`--c${n}`));
    const card = get('--card');
    if (![...colors, card].every((c) => HEX.test(c))) return null;
    return { colors, card, line: get('--line'), muted: get('--muted'), fg: get('--fg') };
}

const gradient = (from: string, to: string, horizontal = false) => ({
    type: 'linear',
    x: 0,
    y: 0,
    x2: horizontal ? 1 : 0,
    y2: horizontal ? 0 : 1,
    colorStops: [
        { offset: 0, color: from },
        { offset: 1, color: to },
    ],
});

const compact = (v: number) =>
    Math.abs(v) >= 1e6
        ? `${fmt.num(v / 1e6, 1)}M`
        : Math.abs(v) >= 1000
          ? `${fmt.num(v / 1000, 1)}k`
          : String(v);

/** Soft axes: no axis line or ticks, muted labels, a dashed grid. What the page sets wins. */
function styleAxis(axis: ChartOption, p: Palette, fallbackType: string): ChartOption {
    if (!axis || typeof axis !== 'object') return axis;
    const value = (axis.type ?? fallbackType) === 'value';
    const base: ChartOption = {
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { color: p.muted, margin: 12, ...(value ? { formatter: compact } : {}) },
        splitLine: { lineStyle: { type: 'dashed', color: p.line } },
    };
    const out = { ...axis };
    for (const part of Object.keys(base)) out[part] = { ...base[part], ...axis[part] };
    return out;
}

const eachAxis = (axis: unknown, p: Palette, fallbackType: string) =>
    Array.isArray(axis)
        ? axis.map((a) => styleAxis(a, p, fallbackType))
        : styleAxis(axis as ChartOption, p, fallbackType);

/** Bars fade from the series colour; areas under a line fade out to the card. */
function styleSeries(series: ChartOption, index: number, p: Palette, horizontal: boolean) {
    if (!series || typeof series !== 'object') return series;
    const color = p.colors[index % p.colors.length]!;
    if (series.type === 'bar') {
        const itemStyle = {
            ...(series.stack ? {} : { borderRadius: horizontal ? [0, 6, 6, 0] : [6, 6, 0, 0] }),
            color: horizontal
                ? gradient(mix(color, p.card, 0.55), color, true)
                : gradient(color, mix(color, p.card, 0.55)),
            ...series.itemStyle,
        };
        return { barMaxWidth: 48, ...series, itemStyle };
    }
    if (series.type === 'line') {
        const out: ChartOption = { ...series, lineStyle: { width: 3, ...series.lineStyle } };
        if (series.areaStyle && !series.areaStyle.color) {
            out.areaStyle = {
                ...series.areaStyle,
                opacity: 1,
                color: gradient(mix(color, p.card, 0.3), p.card),
            };
        }
        return out;
    }
    return series;
}

/** The option the chart gets: the defaults, the kit's look when the theme is readable, `option`. */
function themed(option: ChartOption, p: Palette | null): ChartOption {
    const base = { ...BASE, ...option };
    if (!p) return base;
    const horizontal = !Array.isArray(option.yAxis) && option.yAxis?.type === 'category';
    return {
        color: p.colors,
        ...base,
        tooltip: {
            backgroundColor: p.card,
            borderColor: p.line,
            textStyle: { color: p.fg },
            extraCssText: 'border-radius: 10px;',
            ...base.tooltip,
        },
        ...(option.xAxis && { xAxis: eachAxis(option.xAxis, p, 'category') }),
        ...(option.yAxis && { yAxis: eachAxis(option.yAxis, p, 'value') }),
        ...(Array.isArray(option.series) && {
            series: option.series.map((s: ChartOption, i: number) =>
                styleSeries(s, i, p, horizontal),
            ),
        }),
    };
}

/**
 * An ECharts chart that fills its card's width, follows the panel's size and the light/dark
 * scheme, and redraws when `option` changes. Top-level keys of `option` replace the defaults
 * (an axis tooltip, a tight grid); a pie wants `tooltip: { trigger: 'item' }`.
 *
 * It also gives every chart the kit's look: the theme's series colours (`--c1` to `--c6`), soft
 * axes, bars that fade from their colour and areas that fade out. Anything the page sets on an
 * axis or a series wins.
 *
 *   <Chart option={{ xAxis: {…}, yAxis: {…}, series: [{ type: 'bar', data }] }} />
 */
export function Chart({
    option,
    height = 320,
    onClick,
    className,
}: {
    option: ChartOption;
    height?: number | string;
    onClick?: (event: ChartEvent) => void;
    className?: string;
}) {
    const el = useRef<HTMLDivElement>(null);
    const chart = useRef<EChart | null>(null);
    const optionRef = useRef(option);
    optionRef.current = option;
    const clickRef = useRef(onClick);
    clickRef.current = onClick;
    const dark = useDarkMode();

    useEffect(() => {
        const node = el.current!;
        const c = echarts.init(node, dark ? 'dark' : null);
        chart.current = c;
        c.setOption(themed(optionRef.current, readPalette()), true);
        c.on('click', (event) => clickRef.current?.(event));
        const resize = new ResizeObserver(() => c.resize());
        resize.observe(node);
        return () => {
            resize.disconnect();
            c.dispose();
            chart.current = null;
        };
    }, [dark]);

    useEffect(() => {
        chart.current?.setOption(themed(option, readPalette()), true);
    }, [option]);

    return <div ref={el} className={`chart ${className ?? ''}`} style={{ height }} />;
}
