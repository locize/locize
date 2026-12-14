/* global DOMParser */
import { wrap, unwrapAll } from 'i18next-subliminal'
import { api } from './postMessage.js'
import { store } from '../store.js'
import { validAttributes } from '../vars.js'

// Attributes that are never legitimate translation targets. Event handlers
// (on*) execute script; `style` allows CSS-exfil patterns; `href`/`src`
// carry URL schemes that can execute script. The editor iframe (origin-
// validated upstream) is the only legitimate caller, but this is a
// defence-in-depth layer — even a bug in the iframe or a compromised
// translator tool cannot use postMessage to plant an `onclick=alert(1)`.
const DANGEROUS_ATTR_NAMES = /^(on\w+|style)$/i
const URL_ATTR_NAMES = /^(href|src|action|formaction|xlink:href)$/i
const DANGEROUS_URL_SCHEMES = /^(javascript|data|vbscript|file):/i

// The URL parser drops tabs and newlines anywhere in a URL and controls or
// spaces at its ends, so `java&#9;script:` still runs as javascript: — the
// scheme is tested without any of them. i18nextify (src/localize.js) guards
// translated href/src values with the same check; a change here belongs
// there too.
function isDangerousUrl (value) {
  if (typeof value !== 'string') return false
  return DANGEROUS_URL_SCHEMES.test(value.split('').filter(c => c > ' ').join(''))
}

function isSafeAttributeWrite (attr, value) {
  if (typeof attr !== 'string') return false
  if (DANGEROUS_ATTR_NAMES.test(attr)) return false
  if (URL_ATTR_NAMES.test(attr) && isDangerousUrl(value)) return false
  return true
}

// Removed with their content: they run script, load another document or
// stylesheet, or keep markup out of reach of the attribute pass (<template>
// holds its content in a fragment querySelectorAll never enters).
const DISALLOWED_TAGS = 'script, iframe, object, embed, link, meta, base, style, template'
// SVG's <animate> and <set> can set an attribute such as href to a
// javascript: URL while the page runs; removed in SVG only, an HTML element
// of the same name (a Trans component's tag) keeps its text.
const SVG_NS = 'http://www.w3.org/2000/svg'
const DISALLOWED_SVG_TAGS = 'animate, set'

// Parse the translation HTML in a detached document, strip executable
// content (the tags above, event handlers, javascript:/data:/vbscript:/file:
// URLs) and return the cleaned nodes in a fragment of the page's document.
// The nodes themselves go into the page, never their HTML: parsing the
// serialised result again can build another tree than the one that was
// cleaned (a <template> inside MathML and a table does), and a handler
// stripped here would come back. The translation is parsed as the target
// element's own content (an inert element of the same name and namespace),
// so it gets the tree innerHTML on the target would have built (the
// throwaway document takes the page's quirks mode, which changes how a
// <table> inside a <p> is read), while that document keeps the parse away
// from the live DOM (no fetches, no events). Legitimate translation
// formatting like <b>, <em>, <strong>, <a href="..."> survives. If parsing
// fails the translation shows as text.
function sanitizeTranslationHtml (html, target) {
  const fragment = document.createDocumentFragment()
  try {
    const doctype = document.compatMode === 'BackCompat' ? '' : '<!DOCTYPE html>'
    const doc = new DOMParser().parseFromString(doctype, 'text/html')
    const context = doc.createElementNS(target.namespaceURI, target.localName)
    context.innerHTML = html
    context.querySelectorAll(DISALLOWED_TAGS).forEach(n => n.remove())
    context.querySelectorAll(DISALLOWED_SVG_TAGS).forEach(n => { if (n.namespaceURI === SVG_NS) n.remove() })
    context.querySelectorAll('*').forEach(n => {
      Array.from(n.attributes).forEach(({ name, value }) => {
        if (/^on/i.test(name) || (URL_ATTR_NAMES.test(name) && isDangerousUrl(value))) n.removeAttribute(name)
      })
    })
    while (context.firstChild) fragment.appendChild(context.firstChild)
  } catch (e) {
    while (fragment.firstChild) fragment.removeChild(fragment.firstChild)
    fragment.appendChild(document.createTextNode(html))
  }
  return fragment
}

export function setValueOnNode (meta, value) {
  const item = store.get(meta.eleUniqueID)

  // check if we have an item and that item has same textType
  if (!item || !item.keys[meta.textType]) return
  // the editor keeps the type it first saw for an element; when the element's translations changed
  // since, that type can belong to another key now, and the edit must not land in that key's text
  if (meta.qualifiedKey && item.keys[meta.textType].qualifiedKey !== meta.qualifiedKey) return

  const subliminal = item.subliminals && item.subliminals[meta.textType]
  const txtWithHiddenMeta = subliminal
    ? wrap(value, subliminal)
    : value

  const textTarget = item.textTargets && item.textTargets[meta.textType]
  if (textTarget) {
    // a translation inside a text node: replace just that one, the element's other texts and
    // children stay
    const text = textTarget.node.nodeValue || ''
    const segment = unwrapAll(text)[textTarget.index]
    if (segment) textTarget.node.nodeValue = text.slice(0, segment.start) + txtWithHiddenMeta + text.slice(segment.end)
  } else if (meta.textType === 'text') {
    // data-i18n="key": the element's whole text is the translation
    item.node.textContent = txtWithHiddenMeta
  } else if (meta.textType !== 'html') {
    // an attribute: the parser names the type after it, and reads only these few
    const attr = meta.textType
    if (!validAttributes.includes(attr)) return
    // Drop writes to dangerous attribute names (event handlers, style) and
    // reject javascript:/data:/vbscript:/file: URLs on href/src/action/etc.
    if (!isSafeAttributeWrite(attr, txtWithHiddenMeta)) return
    item.node.setAttribute(attr, txtWithHiddenMeta)
  } else if (meta.textType === 'html') {
    const id = `${meta.textType}-${meta.children}`

    if (!item.originalChildNodes) {
      const clones = []
      item.node.childNodes.forEach(c => {
        // clones.push(c.cloneNode(true));
        clones.push(c) // react needs the original nodes to rerender them
      })
      item.originalChildNodes = clones
    }

    const sanitised = sanitizeTranslationHtml(txtWithHiddenMeta, item.node)

    // simple case - contains all inner HTML - so just replace it
    if (item.children[id].length === item.node.childNodes.length) {
      item.node.textContent = ''
      item.node.appendChild(sanitised)
    } else {
      // more complex...add somewhere in between
      const children = item.children[id]

      const first = children[0].child

      // loop over all childs and append them to source node before first child (the one having the startMarker)
      const nodes = []
      sanitised.childNodes.forEach(c => {
        nodes.push(c)
      })

      nodes.forEach(c => {
        try {
          item.node.insertBefore(c, first)
        } catch (error) {
          item.node.appendChild(c)
        }
      })

      // remove old stuff (startMarker to endHiddenMeta)
      children.forEach(replaceable => {
        if (item.node.contains(replaceable.child)) { item.node.removeChild(replaceable.child) }
      })
    }
  }
}

function handler (payload) {
  const { meta, value } = payload
  if (meta && value !== undefined) {
    setValueOnNode(meta, value)
  }
}

api.addHandler('editKey', handler)
