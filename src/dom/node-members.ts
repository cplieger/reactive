// DOM members read through their prototypes. A <form> exposes each named or
// id'd field as a property that shadows every built-in member of that name
// ([LegacyOverrideBuiltIns],
// https://html.spec.whatwg.org/multipage/forms.html#the-form-element), so
// `form.parentNode` or `form.attributes` can be an <input>. Code that walks
// nodes it did not build reads them here.

export function firstChild(node: Node): ChildNode | null {
  return Reflect.get(Node.prototype, "firstChild", node);
}

export function nextSibling(node: Node): ChildNode | null {
  return Reflect.get(Node.prototype, "nextSibling", node);
}

export function parentNode(node: Node): ParentNode | null {
  return Reflect.get(Node.prototype, "parentNode", node);
}

export function childNodes(node: Node): NodeListOf<ChildNode> {
  return Reflect.get(Node.prototype, "childNodes", node);
}

export function nodeType(node: Node): number {
  return Reflect.get(Node.prototype, "nodeType", node);
}

export function nodeName(node: Node): string {
  return Reflect.get(Node.prototype, "nodeName", node);
}

export function attributes(el: Element): NamedNodeMap {
  return Reflect.get(Element.prototype, "attributes", el);
}

export function getAttribute(el: Element, name: string): string | null {
  return Element.prototype.getAttribute.call(el, name);
}

export function hasAttribute(el: Element, name: string): boolean {
  return Element.prototype.hasAttribute.call(el, name);
}

export function setAttribute(el: Element, name: string, value: string): void {
  Element.prototype.setAttribute.call(el, name, value);
}

export function removeAttribute(el: Element, name: string): void {
  Element.prototype.removeAttribute.call(el, name);
}

export function insertBefore(parent: Node, node: Node, ref: Node | null): void {
  Node.prototype.insertBefore.call(parent, node, ref);
}

export function appendChild(parent: Node, node: Node): void {
  Node.prototype.appendChild.call(parent, node);
}

export function removeChild(parent: Node, node: Node): void {
  Node.prototype.removeChild.call(parent, node);
}

export function remove(el: Element): void {
  Element.prototype.remove.call(el);
}

export function rootNode(node: Node): Node {
  return Node.prototype.getRootNode.call(node);
}

/** The focused element of a document or shadow root, else null. A document's
 *  named images and forms shadow its members too. */
export function activeElement(root: Node): Element | null {
  const type = nodeType(root);
  if (type === 9) {
    return Reflect.get(Document.prototype, "activeElement", root);
  }
  if (type === 11 && "host" in root) {
    return Reflect.get(ShadowRoot.prototype, "activeElement", root);
  }
  return null;
}
