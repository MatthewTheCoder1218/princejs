// princejs/jsx.ts - JSX SSR runtime with typed HTML helpers
/// <reference types="bun-types" />

// ── Types ────────────────────────────────────────────────────────────────────

export interface BaseProps {
  id?: string;
  class?: string;
  style?: string;
  children?: any;
  title?: string;
  hidden?: boolean;
  tabIndex?: number;
  role?: string;
  onclick?: string;
  onsubmit?: string;
  onchange?: string;
  onload?: string;
  onerror?: string;
  onfocus?: string;
  onblur?: string;
  [key: `data-${string}`]: string | number | boolean | undefined;
  [key: `aria-${string}`]: string | number | boolean | undefined;
}

export interface HtmlProps extends BaseProps { lang?: string; dir?: string; }
export interface HeadProps extends BaseProps {}
export interface BodyProps extends BaseProps { onload?: string; onerror?: string; }
export interface TitleProps extends BaseProps {}
export interface MetaProps extends BaseProps { charset?: string; name?: string; content?: string; property?: string; httpEquiv?: string; }
export interface LinkProps extends BaseProps { rel?: string; href?: string; type?: string; media?: string; sizes?: string; }
export interface StyleProps extends BaseProps { type?: string; }
export interface ScriptProps extends BaseProps { src?: string; type?: string; defer?: boolean; async?: boolean; }
export interface AnchorProps extends BaseProps { href?: string; target?: string; rel?: string; download?: string; }
export interface DivProps extends BaseProps {}
export interface SpanProps extends BaseProps {}
export interface ParagraphProps extends BaseProps {}
export interface HeadingProps extends BaseProps {}
export interface FormProps extends BaseProps { action?: string; method?: string; enctype?: string; novalidate?: boolean; }
export interface InputProps extends BaseProps { type?: string; name?: string; value?: string | number; placeholder?: string; required?: boolean; disabled?: boolean; checked?: boolean; min?: number | string; max?: number | string; step?: number | string; pattern?: string; autocomplete?: string; autofocus?: boolean; multiple?: boolean; }
export interface ButtonProps extends BaseProps { type?: string; disabled?: boolean; name?: string; value?: string; }
export interface TextareaProps extends BaseProps { name?: string; placeholder?: string; rows?: number; cols?: number; required?: boolean; disabled?: boolean; maxlength?: number; minlength?: number; }
export interface SelectProps extends BaseProps { name?: string; required?: boolean; disabled?: boolean; multiple?: boolean; size?: number; }
export interface OptionProps extends BaseProps { value?: string | number; selected?: boolean; disabled?: boolean; label?: string; }
export interface ImgProps extends BaseProps { src?: string; alt?: string; width?: number; height?: number; loading?: 'lazy' | 'eager'; decoding?: 'sync' | 'async' | 'auto'; }
export interface AnchorProps extends BaseProps { href?: string; target?: string; rel?: string; download?: string; }
export interface NavProps extends BaseProps {}
export interface FooterProps extends BaseProps {}
export interface HeaderProps extends BaseProps {}
export interface SectionProps extends BaseProps {}
export interface ArticleProps extends BaseProps {}
export interface MainProps extends BaseProps {}
export interface AsideProps extends BaseProps {}
export interface UlProps extends BaseProps {}
export interface OlProps extends BaseProps { start?: number; reversed?: boolean; }
export interface LiProps extends BaseProps { value?: number; }
export interface H1Props extends HeadingProps {}
export interface H2Props extends HeadingProps {}
export interface H3Props extends HeadingProps {}
export interface H4Props extends HeadingProps {}
export interface H5Props extends HeadingProps {}
export interface H6Props extends HeadingProps {}

// ── Utilities ────────────────────────────────────────────────────────────────

// Marks markup produced by this module as trusted, so user-provided text can be
// escaped while components can still compose without double-escaping.
export class SafeHtml {
  constructor(readonly value: string) {}
  toString() { return this.value; }
}

export const raw = (html: string) => new SafeHtml(String(html));

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#x27;',
};

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (char) => ESCAPES[char] ?? char);

const isPlainObject = (obj: any): boolean =>
  obj !== null && typeof obj === 'object' && !Array.isArray(obj)
  && !(obj instanceof Date) && !(obj instanceof RegExp) && !(obj instanceof SafeHtml)
  && typeof obj !== 'string';

function normalizeArgs(args: any[]): { props: Record<string, any>; children: any[] } {
  if (args.length === 0) return { props: {}, children: [] };

  if (args.length === 1 && isPlainObject(args[0])) {
    const { children, ...props } = args[0];
    return {
      props,
      children: children !== undefined ? (Array.isArray(children) ? children : [children]) : [],
    };
  }

  if (isPlainObject(args[0])) {
    const { children: existingChildren, ...props } = args[0];
    const rest = args.slice(1);
    const extracted = existingChildren !== undefined
      ? (Array.isArray(existingChildren) ? existingChildren : [existingChildren])
      : [];
    return { props, children: [...extracted, ...rest] };
  }

  return { props: {}, children: args };
}

const ATTR_MAP: Record<string, string> = {
  className: 'class', htmlFor: 'for', tabIndex: 'tabindex',
  onClick: 'onclick', onChange: 'onchange', onSubmit: 'onsubmit',
  onLoad: 'onload', onError: 'onerror', onFocus: 'onfocus', onBlur: 'onblur',
  httpEquiv: 'http-equiv',
};

const VOID_ELEMENTS = new Set([
  'area','base','br','col','embed','hr','img','input',
  'link','meta','param','source','track','wbr',
]);

const BOOLEAN_ATTRS = new Set([
  'required','disabled','checked','hidden','readonly','autofocus',
  'autoplay','controls','loop','muted','multiple','open','selected',
  'defer','async','novalidate','reversed','async',
]);

function buildAttrs(props: Record<string, any>): string {
  return Object.entries(props)
    .filter(([, v]) => v !== false && v !== null && v !== undefined)
    .map(([key, value]) => {
      const attr = ATTR_MAP[key] ?? key;
      if (value === true) return BOOLEAN_ATTRS.has(attr) ? ` ${attr}` : ` ${attr}="${attr}"`;
      if (typeof value === 'string') return ` ${attr}="${escapeHtml(value)}"`;
      if (typeof value === 'number') return ` ${attr}="${value}"`;
      return '';
    })
    .filter(Boolean)
    .join('');
}

const renderChildren = (children: any): string => {
  if (children === null || children === undefined || children === false) return '';
  if (Array.isArray(children)) return children.map(renderChildren).join('');
  if (children instanceof SafeHtml) return children.value;
  if (typeof children === 'function') {
    const out = (children as () => any)();
    if (out == null) return '';
    if (out instanceof SafeHtml) return out.value;
    if (typeof out === 'string') return escapeHtml(out);
    return renderChildren(out);
  }
  if (typeof children === 'object') {
    // Data objects render as text; strip tag delimiters just in case.
    return JSON.stringify(children).replace(/[<>]/g, (c) => (c === '<' ? '\\u003c' : '\\u003e'));
  }
  return escapeHtml(String(children));
};

// Build a trusted element string from helper arguments.
const element = (tag: string, args: any[], mode: "normal" | "raw" | "none" = "normal") => {
  const { props, children } = normalizeArgs(args);
  const attrs = buildAttrs(props);
  if (mode === "none") return new SafeHtml(`<${tag}${attrs}>`);
  const content = mode === "raw" ? renderRawChildren(children) : renderChildren(children);
  return new SafeHtml(`<${tag}${attrs}>${content}</${tag}>`);
};

// Raw render for <script>/<style> bodies where escaping would break the code.
const renderRawChildren = (children: any): string => {
  if (children === null || children === undefined || children === false) return '';
  if (Array.isArray(children)) return children.map(renderRawChildren).join('');
  if (children instanceof SafeHtml) return children.value;
  if (typeof children === 'function') {
    const out = (children as () => any)();
    if (out == null) return '';
    return out instanceof SafeHtml ? out.value : String(out);
  }
  if (typeof children === 'object') return JSON.stringify(children);
  return String(children);
};

// ── JSX Runtime ──────────────────────────────────────────────────────────────

export const jsx = (tag: string | Function, props: Record<string, any>, ...children: any[]): any => {
  if (typeof tag === 'function') {
    return tag({ ...props, children });
  }

  const { children: propChildren, ...rest } = props || {};
  const allChildren = [...(propChildren !== undefined ? (Array.isArray(propChildren) ? propChildren : [propChildren]) : []), ...children];
  const attrs = buildAttrs(rest);
  const content = tag === 'script' || tag === 'style'
    ? renderRawChildren(allChildren)
    : renderChildren(allChildren);

  if (VOID_ELEMENTS.has(tag)) {
    return content ? `<${tag}${attrs}>${content}` : `<${tag}${attrs}>`;
  }

  return `<${tag}${attrs}>${content}</${tag}>`;
};

export const jsxs = jsx;
export const jsxDEV = jsx;
export const Fragment = (props: { children?: any }) => props.children;

// ── Helper Components ────────────────────────────────────────────────────────
// Each works both as JSX: <Html>...</Html>
// And as direct calls: Html(child1, child2)

export const Html = (...args: any[]) => element("html", args);
export const Head = (...args: any[]) => element("head", args);
export const Body = (...args: any[]) => element("body", args);
export const Title = (...args: any[]) => element("title", args);
export const Meta = (...args: any[]) => element("meta", args, "none");
export const Link = (...args: any[]) => element("link", args, "none");
export const Style = (...args: any[]) => element("style", args, "raw");

export const Script = (...args: any[]) => {
  const { props, children } = normalizeArgs(args);
  if (children.length === 0 && props.src) {
    return new SafeHtml(`<script${buildAttrs(props)}></script>`);
  }
  return element("script", args, "raw");
};

export const Div = (...args: any[]) => element("div", args);
export const Span = (...args: any[]) => element("span", args);
export const P = (...args: any[]) => element("p", args);
export const A = (...args: any[]) => element("a", args);
export const Img = (...args: any[]) => element("img", args, "none");
export const H1 = (...args: any[]) => element("h1", args);
export const H2 = (...args: any[]) => element("h2", args);
export const H3 = (...args: any[]) => element("h3", args);
export const H4 = (...args: any[]) => element("h4", args);
export const H5 = (...args: any[]) => element("h5", args);
export const H6 = (...args: any[]) => element("h6", args);

export const Form = (...args: any[]) => element("form", args);
export const Input = (...args: any[]) => element("input", args, "none");
export const Button = (...args: any[]) => element("button", args);
export const Textarea = (...args: any[]) => element("textarea", args);
export const Select = (...args: any[]) => element("select", args);
export const Option = (...args: any[]) => element("option", args);
export const Nav = (...args: any[]) => element("nav", args);
export const Header = (...args: any[]) => element("header", args);
export const Footer = (...args: any[]) => element("footer", args);
export const Main = (...args: any[]) => element("main", args);
export const Section = (...args: any[]) => element("section", args);
export const Article = (...args: any[]) => element("article", args);
export const Aside = (...args: any[]) => element("aside", args);
export const Ul = (...args: any[]) => element("ul", args);
export const Ol = (...args: any[]) => element("ol", args);
export const Li = (...args: any[]) => element("li", args);
export const Br = () => new SafeHtml('<br>');
export const Hr = () => new SafeHtml('<hr>');

// ── Render Helpers ───────────────────────────────────────────────────────────

export const render = (content: any) => {
  const html = typeof content === 'string' ? content : String(content);
  return new Response(html, {
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
};

export const renderPage = (content: any, status = 200) => {
  const html = typeof content === 'string' ? content : String(content);
  return new Response(html, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
};

// ── Layout Pattern ───────────────────────────────────────────────────────────
// Layouts are just functions that compose pages. No special API needed.
//
// const BaseLayout = (data: { title: string; children: any }) =>
//   Html(
//     Head(Title(data.title), Meta({ charset: "utf-8" })),
//     Body(Div({ class: "container" }, data.children))
//   );
//
// app.get("/", (req) => render(
//   BaseLayout({ title: "Home", children: P("Hello world") })
// ));
//
// For shared partials, just write functions:
// const navbar = () => Nav(A({ href: "/" }, "Home"), A({ href: "/about" }, "About"));
// const footer = () => Footer(P("Built with PrinceJS"));
