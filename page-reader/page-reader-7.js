// Access Browser's page reader: turns the page into a flat list of lines, as a screen reader's
// browse mode does, and acts on the elements those lines stand for. Injected into every page;
// safe to inject more than once.
(function () {
  if (window.__accessBrowser) return;
  // A robot check's own frame is left alone: Cloudflare, hCaptcha and reCAPTCHA watch for anything
  // added to their page or sent to it, and fail the check (Cloudflare's then reloads the page,
  // again and again). The check is read and pressed from the page around it instead.
  const CHECK_FRAME = /(^|\.)challenges\.cloudflare\.com$|(^|\.)hcaptcha\.com$|(^|\.)recaptcha\.net$/i;
  if (window !== window.top && (CHECK_FRAME.test(location.hostname) || /^\/recaptcha\//.test(location.pathname))) return;

  const ids = new WeakMap();
  const nodes = new Map();
  let nextId = 1;
  // This document's own mark: element numbers start again at 1 on every page, so what the app does
  // later with a line (a field typed in for a while) is done only if this is still the same page.
  const documentMark = Math.random().toString(36).slice(2) + Date.now().toString(36);
  function documentIs(mark) { return mark === documentMark; }

  // A file the page makes itself (an export's Download button: a blob: address, often withdrawn the
  // moment it is clicked), kept a little while so the app can read the one it was asked to bring in
  // (Import, Passwords in your Google account), straight into its saved logins, never into Download.
  const madeFiles = new Map();
  try {
    const make = URL.createObjectURL.bind(URL);
    URL.createObjectURL = function (object) {
      const url = make(object);
      try {
        // Not pictures, video or sound, which pages make all the time: only what an export could be.
        if (object instanceof Blob && object.size < 20 * 1024 * 1024 && !/^(image|video|audio|font)\//.test(object.type || '')) {
          madeFiles.set(url, object);
          if (madeFiles.size > 5) madeFiles.delete(madeFiles.keys().next().value);
        }
      } catch (error) { /* nothing kept */ }
      return url;
    };
  } catch (error) { /* left as it was */ }

  // The made file at [url], given to the app by its import channel with [nonce], the app's own mark.
  function madeFileText(url, nonce) {
    const send = (answer) => {
      try { AccessBrowserImport.postMessage(JSON.stringify(Object.assign({ nonce: nonce }, answer))); } catch (error) { /* no channel */ }
    };
    const kept = madeFiles.get(url);
    // As its bytes (base64), so a zip arrives whole as well as a text file.
    const reading = kept ? Promise.resolve(kept) : fetch(url).then((response) => response.blob());
    reading.then((blob) => new Promise((done, failed) => {
      const reader = new FileReader();
      reader.onload = () => done(String(reader.result).replace(/^data:[^,]*,/, ''));
      reader.onerror = () => failed(reader.error);
      reader.readAsDataURL(blob);
    })).then((data) => send({ data: data })).catch((error) => send({ error: String(error) }));
    return 'reading';
  }
  let changeTimer = 0;

  function idOf(element) {
    let id = ids.get(element);
    if (!id) {
      id = nextId++;
      ids.set(element, id);
    }
    nodes.set(id, element);
    return id;
  }

  const SKIPPED = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'TITLE']);
  const TEXT_INPUTS = new Set(['text', 'search', 'email', 'url', 'tel', 'number', 'password', 'date',
    'datetime-local', 'month', 'week', 'time', 'color', 'range', '']);
  const LANDMARK_ROLES = {
    banner: 'banner', navigation: 'navigation', main: 'main', contentinfo: 'content info',
    complementary: 'complementary', search: 'search', form: 'form', region: 'region',
  };

  function collapse(text) {
    return (text || '').replace(/\s+/g, ' ').trim();
  }

  function isHidden(element, style) {
    if (element.hidden) return true;
    if (element.getAttribute('aria-hidden') === 'true') return true;
    return style.display === 'none';
  }

  // A control not drawn at all (display none, hidden, or no box), as sites do to draw their own in its place.
  function controlHidden(control) {
    if (control.hidden || !control.getClientRects().length) return true;
    const style = getComputedStyle(control);
    return style.display === 'none' || isInvisible(style);
  }

  // Hidden by visibility, which a descendant can undo with visibility: visible (as an animated
  // menu's items do): the element itself is not read, but what is visible inside it is.
  function isInvisible(style) {
    return style.visibility === 'hidden' || style.visibility === 'collapse';
  }

  function textIsVisible(node) {
    const parent = node.parentElement;
    return !parent || !isInvisible(getComputedStyle(parent));
  }

  // What an element shows inside it, as the browser draws it: a web component's own inner part
  // (its open shadow root) in place of what it holds, and in a slot what was put there. Sites built
  // of components (UKG's job boards, Salesforce, Microsoft's) keep their links and buttons inside.
  function renderedChildren(node) {
    if (node.shadowRoot) {
      watchShadow(node.shadowRoot);
      return node.shadowRoot.childNodes;
    }
    if (node.tagName === 'SLOT') {
      const assigned = node.assignedNodes({ flatten: true });
      return assigned.length ? assigned : node.childNodes;
    }
    return node.childNodes;
  }

  // The first element matching [selector] in [root], inside its components too.
  function findDeep(root, selector) {
    const direct = root.querySelector(selector);
    if (direct) return direct;
    const hosts = [root, ...root.querySelectorAll('*')].filter((el) => el.shadowRoot);
    for (const host of hosts) {
      const found = findDeep(host.shadowRoot, selector);
      if (found) return found;
    }
    return null;
  }

  // A component's inner part changes out of the page's sight: it is watched as the page is.
  const watchedShadows = new WeakSet();
  function watchShadow(shadow) {
    if (watchedShadows.has(shadow)) return;
    watchedShadows.add(shadow);
    try { observeChanges(shadow); } catch (error) { /* not ready yet */ }
  }

  // The visible text of an element, with images' alternative text, for names.
  function textOf(element) {
    let out = '';
    const walk = (node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        if (textIsVisible(node)) out += node.data;
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE || SKIPPED.has(node.tagName)) return;
      if (node.getAttribute('aria-hidden') === 'true') return;
      const style = getComputedStyle(node);
      if (style.display === 'none') return;
      if (isInvisible(style)) {
        for (const child of renderedChildren(node)) walk(child);
        return;
      }
      const label = node.getAttribute('aria-label');
      if (label) {
        out += ' ' + label + ' ';
        return;
      }
      if (node.tagName === 'IMG' || node.getAttribute('role') === 'img') {
        out += ' ' + (node.getAttribute('alt') || node.getAttribute('title') || '') + ' ';
        return;
      }
      const block = !style.display.startsWith('inline');
      if (block) out += ' ';
      for (const child of renderedChildren(node)) walk(child);
      if (block) out += ' ';
    };
    walk(element);
    return collapse(out);
  }

  function labelledBy(element) {
    const ref = element.getAttribute('aria-labelledby');
    if (!ref) return '';
    return collapse(ref.split(/\s+/).map((id) => {
      const target = document.getElementById(id);
      // A label pointed to by id counts even when hidden (icon buttons' tooltips are).
      return target ? textOf(target) || collapse(target.getAttribute('aria-label') || target.textContent) : '';
    }).join(' '));
  }

  // The accessible name, by the usual order: labelled-by, aria-label, label, then content.
  function nameOf(element, fromContent) {
    const byRef = labelledBy(element);
    if (byRef) return byRef;
    const label = collapse(element.getAttribute('aria-label'));
    const labels = element.labels && element.labels.length ? collapse(Array.from(element.labels).map(labelText).join(' ')) : '';
    // An aria-label that is only the field's own code name ("items-0-doh", as a form library fills it
    // in) gives way to the label the page shows: "For Sensors, how many days will your supply last?"
    if (label && !(labels && codeName(label, element))) return label;
    if (labels) return labels;
    if (label) return label;
    if (fromContent) {
      const content = textOf(element);
      if (content) return content;
    }
    return collapse(element.getAttribute('title') || element.getAttribute('placeholder') || element.getAttribute('alt') || '');
  }

  // Whether [name] is a field's code name, not words: its own id or name, or one word joined by
  // dashes or underscores with a digit in it ("items-0-doh", "field_12").
  function codeName(name, element) {
    if (name === element.id || name === element.getAttribute('name')) return true;
    return !/\s/.test(name) && /[-_]/.test(name) && /\d/.test(name);
  }

  // A label's own words: a drop-down or text area inside it (<label>Size <select>...) is left out, or
  // its options were read as part of its name ("Size Small Large, combo box, Small").
  function labelText(label) {
    let text = collapse(textOf(label));
    for (const control of label.querySelectorAll('select, textarea')) {
      const own = collapse(textOf(control));
      if (own) text = collapse(text.replace(own, ' '));
    }
    return text;
  }

  // A %-escape decoded, or the text as it is where the escape is malformed (decodeURIComponent throws).
  function safeDecode(text) {
    try { return decodeURIComponent(text); } catch (error) { return text; }
  }

  // Text a site left in place of a description ("Generic placeholder image", "Description of
  // image here", "image"): no description at all, as it says nothing.
  const PLACEHOLDER_NAME = /^(generic )?(placeholder|dummy)( image| img| photo| picture)?$|^(description|alt text|alternative text) (of|for) (the )?image( here| goes here)?$|^(image|img|photo|picture|icon|graphic|logo|spacer|blank)( \d+)?$|^(insert )?(alt|alt text) here$/i;

  function meaningful(name) {
    return PLACEHOLDER_NAME.test(collapse(name).replace(/[.\s]+$/, '')) ? '' : name;
  }

  function linkName(element) {
    const name = meaningful(nameOf(element, true));
    if (name) return name;
    const href = element.getAttribute('href') || '';
    if (!href || href.startsWith('#') || href.toLowerCase().startsWith('javascript:')) return '';
    const last = href.split(/[?#]/)[0].split('/').filter(Boolean).pop();
    return last ? safeDecode(last) : href;
  }

  function landmarkOf(element) {
    const role = element.getAttribute('role');
    if (role && LANDMARK_ROLES[role]) {
      if ((role === 'region' || role === 'form') && !nameOf(element, false)) return null;
      return LANDMARK_ROLES[role];
    }
    if (role) return null;
    const inSection = () => element.parentElement && element.parentElement.closest('article, aside, main, nav, section');
    switch (element.tagName) {
      case 'MAIN': return 'main';
      case 'NAV': return 'navigation';
      case 'ASIDE': return 'complementary';
      case 'HEADER': return inSection() ? null : 'banner';
      case 'FOOTER': return inSection() ? null : 'content info';
      case 'FORM': return nameOf(element, false) ? 'form' : null;
      case 'SECTION': return nameOf(element, false) ? 'region' : null;
      case 'SEARCH': return 'search';
    }
    return null;
  }

  const UNNAMING_WORDS = new Set(['input', 'button', 'btn', 'checkbox', 'check', 'box', 'toggle', 'js', 'cdx', 'ui',
    'mw', 'mf', 'list', 'icon', 'wrapper', 'container', 'el', 'id', 'control', 'field', 'trigger', 'link', 'item',
    'element', 'component', 'ripple', 'star', 'inserted', 'ng', 'sm', 'lg', 'md', 'xs', 'flex', 'mt', 'mb', 'ml', 'mr', 'px', 'py']);

  // Classes a framework puts on every control (PrimeNG's p-element and p-component, Angular's
  // ng-star-inserted): they name nothing, and "element, button" was all a PrimeNG button said.
  const FRAMEWORK_CLASS = /^(p-(element|component|ripple|button|link|inputtext|inputwrapper.*)|ng-.*|mat-.*|mdc-.*|cdk-.*|ant-btn.*|el-button.*|btn(-.*)?|button)$/i;

  // An icon-only button named from its icon (PrimeNG's pi-times, Font Awesome's fa-trash, Material's
  // mi-add-circle-outline or a ligature such as "close"): what the icon stands for.
  const ICON_NAMES = [
    [['times', 'close', 'xmark', 'x', 'clear', 'cancel'], 'Close'], [['plus', 'add'], 'Add'], [['minus', 'remove', 'subtract'], 'Remove'],
    [['pencil', 'edit', 'pen'], 'Edit'], [['trash', 'delete', 'bin'], 'Delete'], [['search', 'magnifying'], 'Search'],
    [['angle-up', 'chevron-up', 'caret-up', 'arrow-up', 'expand-less'], 'Up'], [['angle-down', 'chevron-down', 'caret-down', 'arrow-down', 'expand-more'], 'Down'],
    [['angle-left', 'chevron-left', 'caret-left', 'arrow-left', 'back'], 'Previous'], [['angle-right', 'chevron-right', 'caret-right', 'arrow-right', 'forward'], 'Next'],
    [['bars', 'hamburger', 'menu'], 'Menu'], [['cog', 'gear', 'settings'], 'Settings'], [['info'], 'Information'],
    [['question', 'help'], 'Help'], [['download'], 'Download'], [['upload'], 'Upload'], [['print'], 'Print'],
    [['refresh', 'sync', 'redo'], 'Refresh'], [['copy'], 'Copy'], [['share'], 'Share'], [['filter'], 'Filter'],
    [['calendar'], 'Calendar'], [['eye-slash', 'visibility-off'], 'Hide'], [['eye', 'visibility'], 'Show'],
    [['ellipsis', 'more', 'kebab'], 'More options'], [['home'], 'Home'], [['user', 'account', 'person'], 'Account'],
    [['bell', 'notifications'], 'Notifications'], [['check', 'done'], 'Done'], [['heart', 'favorite', 'favourite', 'star'], 'Favourite'],
    [['play'], 'Play'], [['pause'], 'Pause'], [['send'], 'Send'],
  ];

  // An icon's word ("angle-up", "add-circle-outline") matched by whole parts: "add" is not "address".
  function iconWord(word) {
    const parts = word.split(/[-_]/);
    const found = ICON_NAMES.find(([keys]) => keys.some((key) => key.includes('-') ? ('-' + word + '-').includes('-' + key + '-') : parts.includes(key)));
    return found ? found[1] : '';
  }
  const ICON_CLASS = /^(pi|fa[srlbdk]?|fa-.*|bi|bi-.*|mi|mi-.*|material-icons.*|material-symbols.*|icon|icon-.*|.*-icon|glyphicon.*|ti-.*|las|lar|la-.*)$/;

  function iconName(element) {
    for (const icon of [element, ...element.querySelectorAll('i, span, svg, use')].slice(0, 8)) {
      const words = [];
      const classes = typeof icon.className === 'string' ? icon.className : (icon.getAttribute('class') || '');
      for (const word of classes.split(/\s+/)) {
        if (ICON_CLASS.test(word) || /^(pi|fa|bi|mi|la|ti|icon)-/.test(word)) words.push(word.replace(/^(pi|fa[srlbdk]?|bi|mi(-round|-outlined|-sharp)?|la|ti|icon)-/, ''));
      }
      if (icon.tagName && icon.tagName.toLowerCase() === 'use') words.push((icon.getAttribute('href') || icon.getAttribute('xlink:href') || '').replace(/^.*#/, ''));
      // A ligature font draws the icon from its own text ("close", "add_circle").
      if (/material-(icons|symbols)/.test(classes)) words.push(collapse(icon.textContent).replace(/_/g, '-'));
      for (const word of words.map((w) => w.toLowerCase()).filter((w) => w && !ICON_CLASS.test(w))) {
        const found = iconWord(word);
        if (found) return found;
      }
    }
    return '';
  }

  function guessName(element) {
    if (['BUTTON', 'A'].includes(element.tagName) || element.getAttribute('role') === 'button') {
      const icon = iconName(element);
      if (icon) return icon;
    }
    const classNames = typeof element.className === 'string' ? element.className.split(/\s+/).filter((word) => word && !FRAMEWORK_CLASS.test(word)) : [];
    const candidates = [element.id, element.getAttribute('name'), element.getAttribute('data-event-name'), ...classNames.slice(0, 3)];
    for (const raw of candidates) {
      if (!raw || !/[a-z]{3}/i.test(raw)) continue;
      const words = raw.replace(/([a-z])([A-Z])/g, '$1 $2').split(/[^A-Za-z]+/)
        .map((word) => word.toLowerCase()).filter((word) => word.length > 1 && !UNNAMING_WORDS.has(word));
      if (words.length) return words.join(' ');
    }
    return '';
  }

  // The outermost element showing the hand pointer (a page's sign, to a mouse, that it can be clicked),
  // where nothing says so in the page: its parent does not show the hand too.
  function pointerTarget(element) {
    if (['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'LABEL', 'BODY', 'HTML'].includes(element.tagName)) return false;
    if (getComputedStyle(element).cursor !== 'pointer') return false;
    const parent = element.parentElement;
    return !parent || getComputedStyle(parent).cursor !== 'pointer';
  }

  // What a form control or widget is, as a line, or null for what is not one; one with no name is
  // named from its id or class.
  function controlOf(element) {
    const line = controlLine(element);
    if (line && !line.text) line.text = guessName(element);
    return line;
  }

  function controlLine(element) {
    const tag = element.tagName;
    const role = element.getAttribute('role');
    const line = { id: idOf(element) };
    if (element.disabled || element.getAttribute('aria-disabled') === 'true') line.disabled = true;
    if (element.required || element.getAttribute('aria-required') === 'true') line.required = true;
    const expanded = element.getAttribute('aria-expanded');
    if (expanded === 'true' || expanded === 'false') line.expanded = expanded === 'true';

    if (tag === 'INPUT') {
      const type = (element.getAttribute('type') || '').toLowerCase();
      if (type === 'hidden') return null;
      const asButton = role === 'button' || role === 'menuitem' || role === 'tab';
      if ((type === 'checkbox' || type === 'radio') && asButton) {
        line.role = 'button';
        line.roleName = role === 'menuitem' ? 'menu item' : role === 'tab' ? 'tab' : '';
        line.text = nameOf(element, false);
        return line;
      }
      if (type === 'checkbox' || type === 'radio') {
        line.role = type;
        line.text = nameOf(element, false);
        line.checked = element.checked;
        return line;
      }
      if (type === 'submit' || type === 'button' || type === 'reset' || type === 'image') {
        line.role = 'button';
        line.text = nameOf(element, false) || element.value || element.getAttribute('alt') || (type === 'reset' ? 'Reset' : 'Submit');
        return line;
      }
      if (type === 'file') {
        line.role = 'button';
        line.inputType = 'file';
        line.text = (nameOf(element, false) || 'Choose file');
        return line;
      }
      if (TEXT_INPUTS.has(type) || !type) {
        line.role = 'edit';
        line.text = nameOf(element, false);
        line.password = type === 'password';
        line.inputType = type;
        line.value = element.value || '';
        line.autofill = autofillKeyOf(element);
        // Enter in a card field never sends the form: a payment goes only from its own button.
        line.submits = submitsOnEnter(element, type) && !line.autofill.startsWith('cc-');
        line.fieldName = element.name || element.id || '';
        return line;
      }
      return null;
    }
    if (tag === 'TEXTAREA') {
      line.role = 'edit';
      line.text = nameOf(element, false);
      line.value = element.value || '';
      // A search box drawn as a text area (Google's) is one line, and Enter searches.
      const searchLike = role === 'combobox' || role === 'searchbox' || element.getAttribute('aria-autocomplete') ||
        element.name === 'q' || element.closest('[role=search], form[role=search]');
      line.multiLine = !searchLike;
      line.fieldName = element.name || element.id || '';
      line.submits = !!searchLike;
      return line;
    }
    if (tag === 'SELECT') {
      line.role = 'combo';
      line.text = nameOf(element, false);
      line.options = Array.from(element.options).map((option) => collapse(option.label || option.text));
      line.selected = element.selectedIndex;
      line.value = element.selectedIndex >= 0 ? line.options[element.selectedIndex] : '';
      return line;
    }
    if (tag === 'BUTTON' || role === 'button') {
      line.role = 'button';
      line.text = nameOf(element, true);
      const pressed = element.getAttribute('aria-pressed');
      if (pressed === 'true' || pressed === 'false') line.pressed = pressed === 'true';
      return line;
    }
    if (tag === 'SUMMARY') {
      line.role = 'button';
      line.text = nameOf(element, true);
      const details = element.parentElement;
      if (details && details.tagName === 'DETAILS') line.expanded = details.open;
      return line;
    }
    if (role === 'checkbox' || role === 'switch' || role === 'menuitemcheckbox') {
      line.role = 'checkbox';
      line.text = nameOf(element, true);
      line.checked = element.getAttribute('aria-checked') === 'true';
      return line;
    }
    if (role === 'radio' || role === 'menuitemradio') {
      line.role = 'radio';
      line.text = nameOf(element, true);
      line.checked = element.getAttribute('aria-checked') === 'true';
      return line;
    }
    if (role === 'textbox' || role === 'searchbox' || element.isContentEditable && element.getAttribute('contenteditable') !== null) {
      line.role = 'edit';
      line.text = nameOf(element, false);
      line.value = collapse(element.innerText);
      line.editable = true;
      line.multiLine = element.getAttribute('aria-multiline') === 'true';
      line.submits = role === 'searchbox';
      return line;
    }
    // A list box is walked into, so its options are read one to a line; a combo box drawn by the
    // page says only its chosen value, never every option it holds.
    if (role === 'combobox') {
      line.role = 'combo';
      line.text = nameOf(element, false);
      const active = document.getElementById(element.getAttribute('aria-activedescendant') || '');
      let value = element.getAttribute('aria-valuetext') || (active ? textOf(active) : '');
      if (!value && element.children.length === 0) value = element.textContent;
      line.value = collapse(value).slice(0, 120);
      return line;
    }
    if (role === 'tab' || role === 'menuitem' || role === 'option' || role === 'treeitem') {
      line.role = 'button';
      line.roleName = role === 'menuitem' ? 'menu item' : role === 'treeitem' ? 'tree item' : role;
      line.text = nameOf(element, true);
      if (element.getAttribute('aria-selected') === 'true') line.selectedState = true;
      return line;
    }
    // Made clickable without being marked as a button: an onclick, Google's own jsaction click
    // (Drive, Docs, Classroom), or a tabindex that puts it among the keys' stops. A button, if it is
    // a short name with nothing clickable inside it.
    const clickable = element.hasAttribute('onclick') || /(^|;)\s*click:/.test(element.getAttribute('jsaction') || '') ||
      (element.getAttribute('tabindex') !== null && element.tabIndex >= 0 && !['A', 'IFRAME', 'VIDEO', 'AUDIO'].includes(tag) && !role) ||
      pointerTarget(element);
    if (clickable && !element.querySelector('a[href], button, input, select, textarea, h1, h2, h3, h4, h5, h6, [role], [onclick], [jsaction*="click:"], [tabindex]')) {
      const name = nameOf(element, true);
      if (name && name.length <= 80) {
        line.role = 'button';
        line.text = name;
        return line;
      }
    }
    return null;
  }

  // Pressing Enter in a field submits its form in an ordinary browser when it is a search box or
  // the form's only text field: finishing the field here does the same.
  function submitsOnEnter(element, type) {
    if (type === 'search' || element.getAttribute('role') === 'searchbox' || element.getAttribute('role') === 'combobox') return true;
    const form = element.form;
    // A field outside any form (Google's sign-in) is the page's own to act on Enter, as its script listens for.
    if (!form) return true;
    const fields = Array.from(form.elements).filter((field) =>
      field.tagName === 'INPUT' && TEXT_INPUTS.has((field.getAttribute('type') || '').toLowerCase()) &&
      (field.getAttribute('type') || '').toLowerCase() !== 'hidden');
    // As a browser submits a form on Enter: when it has a submit button, or only one text field.
    return fields.length === 1 || !!defaultButton(form);
  }

  // A choice's group: its fieldset, a group or radio group, or a form builder's box around one field
  // (Gravity Forms, WPForms, Formidable, Bootstrap).
  const CHOICE_GROUP = 'fieldset, [role=group], [role=radiogroup], .gfield, .wpforms-field, .frm_form_field, .form-group';

  // Whether a choice must be answered: marked so on it or on its group, or said so in the group's own
  // words ("(Required)", a closing *), as WordPress forms often mark only the group's heading.
  function choiceRequired(field) {
    if (field.required || field.getAttribute('aria-required') === 'true') return true;
    const group = field.closest(CHOICE_GROUP);
    if (!group || group === field.form) return false;
    if (group.getAttribute('aria-required') === 'true') return true;
    if (/(^|\s)(gfield_contains_required|wpforms-field-required|frm_required_field|required)(\s|$)/i.test(group.className || '')) return true;
    const heading = group.querySelector('legend, .gfield_label, .wpforms-field-label, .frm_primary_label');
    const words = heading ? collapse(heading.textContent) : '';
    // "Phone (not required)" and "(optional)" are the opposite.
    if (/not required|\boptional\b/i.test(words)) return false;
    return /\(required\)|\brequired\b|\*\s*$/i.test(words);
  }

  // What a choice's group is called: its legend or heading, else the choice's own name.
  function choiceGroupName(field) {
    const group = field.closest(CHOICE_GROUP);
    const heading = group && group.querySelector('legend, .gfield_label, .wpforms-field-label, .frm_primary_label');
    const said = heading ? collapse(textOf(heading)).replace(/\s*\(required\)\s*$/i, '').replace(/\s*\*\s*$/, '').replace(/\s*:\s*$/, '') : '';
    return said || nameOf(field, false) || 'A choice';
  }

  // The required choices in [scope] not yet answered, one for each group: radio buttons with none chosen,
  // check boxes with none checked, a drop-down left empty. [except]: the field being finished.
  function unansweredChoices(scope, except) {
    const seen = new Set();
    const missing = [];
    for (const field of scope.querySelectorAll('input[type=checkbox], input[type=radio], select')) {
      if (field === except || field.disabled || !visible(field) && field.tagName === 'SELECT') continue;
      // A question the form has hidden (Gravity Forms' conditional logic hides its whole box) is not
      // asked: only the choice itself may be hidden, behind a label drawn in its place.
      const shownBox = field.closest(CHOICE_GROUP) || field.parentElement || field;
      if (!shownBox.getClientRects().length || getComputedStyle(shownBox).visibility === 'hidden') continue;
      const type = (field.getAttribute('type') || '').toLowerCase();
      const group = type === 'radio' && field.name ? 'radio:' + field.name : (field.closest(CHOICE_GROUP) || field);
      if (seen.has(group)) continue;
      seen.add(group);
      if (!choiceRequired(field)) continue;
      let answered;
      if (field.tagName === 'SELECT') answered = !!String(field.value || '').trim();
      else if (type === 'radio' && field.name) answered = Array.from(scope.querySelectorAll('input[type=radio]')).some((radio) => radio.name === field.name && radio.checked);
      else {
        const box = field.closest(CHOICE_GROUP);
        answered = box ? Array.from(box.querySelectorAll('input[type=checkbox]')).some((other) => other.checked) : field.checked;
      }
      if (!answered) missing.push({ field, name: choiceGroupName(field), kind: field.tagName === 'SELECT' ? 'nothing chosen' : type === 'radio' ? 'nothing chosen' : 'nothing checked' });
    }
    return missing;
  }

  // How many other boxes a person can type in, in [target]'s form, are still empty: only the required
  // ones when the form marks any (a Middle name or Promo code box never holds a form back); and the
  // required choices not yet made (Gravity Forms' "This form is only for North American Customers").
  function emptyFieldsBeside(target) {
    const boxes = Array.from(target.form.elements).filter((field) => {
      if (field === target || field.disabled || field.readOnly) return false;
      const type = (field.getAttribute('type') || 'text').toLowerCase();
      const typed = (field.tagName === 'INPUT' && TEXT_INPUTS.has(type) && type !== 'hidden') || field.tagName === 'TEXTAREA';
      return typed && visible(field);
    });
    const required = (field) => field.required || field.getAttribute('aria-required') === 'true';
    const marked = boxes.some(required) || required(target);
    return boxes.filter((field) => (!marked || required(field)) && !String(field.value || '').trim()).length +
      unansweredChoices(target.form, target).length;
  }

  function defaultButton(form) {
    return Array.from(form.querySelectorAll('button, input[type=submit], input[type=image]')).find((button) => {
      const type = (button.getAttribute('type') || 'submit').toLowerCase();
      return (type === 'submit' || type === 'image') && !button.disabled;
    }) || null;
  }

  // A table cell's place and headers, for moving by row and column: its table, row and column
  // (counting column spans), the header above it, and the header that starts its row.
  // A table holding data rather than laying out a page: one with headers, a caption, or a role
  // saying so. Layout tables (most e-mail is built of them) are read as plain text.
  function isDataTable(table) {
    const role = table.getAttribute('role');
    if (role === 'presentation' || role === 'none') return false;
    if (role === 'table' || role === 'grid' || role === 'treegrid') return true;
    if (table.caption || table.tHead || table.getAttribute('summary')) return true;
    if (table.querySelector('table')) return false;
    return !!table.querySelector('th, td[scope], td[headers]');
  }

  function cellOf(cell) {
    const row = cell.parentElement;
    const table = cell.closest('table');
    if (!row || !table || typeof row.rowIndex !== 'number' || !isDataTable(table)) return null;
    let column = 0;
    for (const before of row.cells) {
      if (before === cell) break;
      column += before.colSpan || 1;
    }
    const headerAt = (headerRow) => {
      if (!headerRow) return null;
      let at = 0;
      for (const candidate of headerRow.cells) {
        if (at === column) return candidate.tagName === 'TH' ? candidate : null;
        at += candidate.colSpan || 1;
        if (at > column) return null;
      }
      return null;
    };
    const top = table.tHead && table.tHead.rows.length ? table.tHead.rows[table.tHead.rows.length - 1] : table.rows[0];
    const columnHeader = top && top !== row ? headerAt(top) : null;
    const first = row.cells[0];
    const rowHeader = first && first !== cell && first.tagName === 'TH' ? first : null;
    return {
      table: idOf(table), row: row.rowIndex, column,
      columnHeader: columnHeader ? textOf(columnHeader) : '', rowHeader: rowHeader ? textOf(rowHeader) : '',
    };
  }

  // What reader mode leaves out of an article: references and their list, edit links, navigation
  // boxes, side panels, forms and footers.
  const READER_SKIP = 'nav, aside, footer, form, [role=navigation], [role=complementary], [role=contentinfo], ' +
    'sup.reference, .reference, .reflist, .references, .mw-references-wrap, .mw-editsection, .navbox, .vertical-navbox, ' +
    '.metadata, .infobox-navbar, .sistersitebox, .noprint, .share, .social, .related, .advert, .ad, .comments';

  // The page as lines; root for part of it (reader mode), which keeps the page's element ids.
  // The dialog open in front of the page, if any: a modal one (aria-modal, a <dialog> shown as modal)
  // first, else an alert dialog or dialog that shows. Hidden ones (kept ready, aria-hidden) are not.
  function openDialog() {
    const shows = (el) => el.getClientRects().length && !el.closest('[aria-hidden=true]') && !isInvisible(getComputedStyle(el));
    const all = Array.from(document.querySelectorAll('[aria-modal=true], dialog[open], [role=dialog], [role=alertdialog]')).filter(shows);
    const modal = (el) => el.getAttribute('aria-modal') === 'true' || (el.tagName === 'DIALOG' && (() => { try { return el.matches(':modal'); } catch (error) { return false; } })());
    return all.filter(modal).pop() || all.filter((el) => el.getAttribute('role') === 'alertdialog').pop() || null;
  }

  function extract(root, keepIds) {
    const started = performance.now();
    if (!keepIds) nodes.clear();
    const lines = [];
    const dialog = root ? null : openDialog();
    const dialogName = dialog ? (nameOf(dialog, false) || dialog.getAttribute('title') || 'Dialog') : '';
    let text = '';
    let starts = [];
    let listItem = false;
    let textOwner = null;
    let cell = null;

    function push(line) {
      if (starts.length) {
        line.starts = starts;
        starts = [];
      }
      if (listItem) {
        line.listItem = true;
        listItem = false;
      }
      if (cell) line.cell = cell;
      lines.push(line);
    }

    function flush() {
      const content = collapse(text);
      text = '';
      if (content) push({ role: 'text', text: content, id: textOwner ? idOf(textOwner) : 0 });
      textOwner = null;
    }

    function walk(node, inLink) {
      if (node.nodeType === Node.TEXT_NODE) {
        if (!textIsVisible(node)) return;
        if (!textOwner) textOwner = node.parentElement;
        text += node.data;
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE || SKIPPED.has(node.tagName)) return;
      const element = node;
      const style = getComputedStyle(element);
      if (isHidden(element, style)) return;
      if (isInvisible(style)) {
        for (const child of renderedChildren(element)) walk(child, inLink);
        return;
      }
      const tag = element.tagName;
      const role = element.getAttribute('role');
      if (root && element.matches(READER_SKIP)) return;
      // A frame's content is the page's whatever its role (Apple's sign-in frame is role="none").
      if ((role === 'presentation' || role === 'none') && tag !== 'IFRAME' && tag !== 'FRAME') {
        for (const child of renderedChildren(element)) walk(child, inLink);
        return;
      }

      const headingLevel = /^H[1-6]$/.test(tag) ? Number(tag[1])
        : role === 'heading' ? Number(element.getAttribute('aria-level') || 2) : 0;
      if (headingLevel) {
        flush();
        const link = findDeep(element, 'a[href]');
        // An accordion's heading holds its button (Apple's job filters): Enter presses it, and it says whether it is open.
        const button = link ? null : findDeep(element, 'button, [role=button], summary');
        const line = { role: 'heading', level: headingLevel, text: textOf(element), id: idOf(element), link: link ? idOf(link) : 0, href: link ? link.href : '' };
        if (button) {
          line.button = idOf(button);
          const expanded = button.getAttribute('aria-expanded');
          if (expanded === 'true' || expanded === 'false') line.expanded = expanded === 'true';
          else if (button.tagName === 'SUMMARY' && button.parentElement && button.parentElement.tagName === 'DETAILS') line.expanded = button.parentElement.open;
        }
        push(line);
        return;
      }

      if ((tag === 'A' && element.hasAttribute('href')) || role === 'link') {
        flush();
        const name = linkName(element);
        if (!name) return;
        push({ role: 'link', text: name, id: idOf(element), href: element.href || '' });
        return;
      }

      // A label is read as its control's name, not again as text beside it.
      if (tag === 'LABEL' && element.control && !element.querySelector('a[href]')) {
        // A check box or radio button the site hid, its label drawn as the button instead (a "Yes"
        // and "No" pair, a styled toggle): the label is read as it, and pressing it works the hidden one.
        const control = element.control;
        if ((control.type === 'checkbox' || control.type === 'radio') && controlHidden(control)) {
          const line = controlOf(control);
          const name = collapse(textOf(element));
          if (line && name) {
            flush();
            line.text = name;
            line.id = idOf(element);
            push(line);
          }
          return;
        }
        // A file picker the site hid behind its own "Upload" button: the label is that button, and
        // pressing it opens the picker (the browser gives the page a real key first, so it may).
        if (control.type === 'file' && controlHidden(control)) {
          flush();
          push({ role: 'button', text: collapse(textOf(element)) || 'Choose file', id: idOf(element) });
          return;
        }
        if (element.contains(control)) walk(control, inLink);
        return;
      }

      // A progress bar (an upload, a step of a form): its name and how far it is.
      if (tag === 'PROGRESS' || role === 'progressbar') {
        flush();
        const percent = progressOf(element);
        const name = nameOf(element, false);
        push({ role: 'text', text: [name, 'progress bar', percent === null ? 'busy' : percent + ' percent'].filter(Boolean).join(', '), id: idOf(element) });
        return;
      }

      const control = controlOf(element);
      if (control) {
        flush();
        push(control);
        return;
      }

      if (tag === 'IMG' || role === 'img' || (tag === 'svg' && element.getAttribute('role') === 'img')) {
        const alt = element.getAttribute('alt');
        if (alt === '' && !element.getAttribute('aria-label')) return;
        const name = meaningful(nameOf(element, false) || alt || '');
        // No description at all (or a placeholder's): a spacer, a tracker or a decoration, as screen readers treat it.
        if (!collapse(name)) return;
        flush();
        push({ role: 'graphic', text: collapse(name), id: idOf(element) });
        return;
      }

      if (tag === 'HR' || role === 'separator') {
        flush();
        push({ role: 'separator', text: '', id: idOf(element) });
        return;
      }

      if (tag === 'IFRAME' || tag === 'FRAME') {
        flush();
        const frameLine = { role: 'frame', text: nameOf(element, false) || element.getAttribute('name') || '', id: idOf(element) };
        push(frameLine);
        let inner = null;
        try { inner = element.contentDocument; } catch (error) { inner = null; }
        if (inner && inner.body) {
          walk(inner.body, false);
          flush();
        } else if (element.contentWindow && !isCheckFrame(element)) {
          // Another site's frame (a sign-in form, a card field): the page reader running inside it is
          // asked for its lines, which it gives the app itself; they are read here, after this line.
          frameLine.frameKey = frameLine.id;
          try { element.contentWindow.postMessage({ accessBrowserFrame: frameLine.id }, '*'); } catch (error) { /* gone */ }
        }
        return;
      }

      if (tag === 'VIDEO' || tag === 'AUDIO' || tag === 'OBJECT' || tag === 'EMBED') {
        flush();
        push({ role: 'object', text: nameOf(element, false) || tag.toLowerCase(), id: idOf(element) });
        return;
      }

      if (tag === 'BR') {
        flush();
        return;
      }

      // A table cell: each line in it carries its place, for Enter with dots 2, 3, 5 and 6.
      if (tag === 'TD' || tag === 'TH') {
        flush();
        const outer = cell;
        cell = cellOf(element) || outer;
        for (const child of renderedChildren(element)) walk(child, inLink);
        flush();
        cell = outer;
        return;
      }

      const block = !style.display.startsWith('inline') && style.display !== 'contents';
      if (block) flush();

      const landmark = landmarkOf(element);
      if (landmark) starts.push({ kind: 'landmark', name: landmark, label: nameOf(element, false) });

      if (tag === 'UL' || tag === 'OL' || role === 'list') {
        const items = Array.from(element.children).filter((child) => child.tagName === 'LI' || child.getAttribute('role') === 'listitem').length;
        // An empty list (a menu not filled in yet) is nothing to announce.
        if (items) starts.push({ kind: 'list', count: items });
      } else if ((tag === 'LI' || role === 'listitem')) {
        flush();
        listItem = true;
      } else if ((tag === 'TABLE' && isDataTable(element)) || role === 'table' || role === 'grid') {
        const rows = element.rows ? element.rows.length : element.querySelectorAll('[role=row]').length;
        let columns = 0;
        if (element.rows) for (const row of element.rows) columns = Math.max(columns, row.cells.length);
        starts.push({ kind: 'table', rows, columns });
      } else if (tag === 'BLOCKQUOTE') {
        starts.push({ kind: 'quote' });
      }

      for (const child of renderedChildren(element)) walk(child, inLink);
      if (block || tag === 'LI') flush();
    }

    const start = root || document.body;
    if (start) walk(start, false);
    flush();
    // The open dialog's lines, marked with its name, for the app to move into it and say it.
    if (dialog) {
      lines.forEach((line) => {
        const el = nodes.get(line.id);
        if (el && (el === dialog || dialog.contains(el))) line.dialog = dialogName;
      });
    }
    // Containers left open with nothing after them are dropped.
    // A feed opened as a page (RSS or Atom shown as XML) is said so, to be read as a list instead.
    // The engine's XML viewer makes the root an html element, so the content type tells it too.
    const type = document.contentType || '';
    const feed = /^(rss|feed|rdf:rdf)$/i.test(document.documentElement ? document.documentElement.nodeName : '') ||
      /rss|atom/i.test(type) || (/xml/i.test(type) && !!document.querySelector('channel item, feed entry, item, entry'));
    lastLines = lines;
    const captcha = captchaKind();
    // How long the page took to read, for the diagnostic log.
    const ms = Math.round(performance.now() - started);
    return JSON.stringify({ title: document.title, url: location.href, doc: documentMark, lines, feed, captcha, ms });
  }

  // A CAPTCHA the person has to answer: its kind, or '' for none. Only one that shows counts: many
  // pages carry an invisible reCAPTCHA or hCaptcha that never asks anything.
  /** A robot check's frame, which is never sent anything (see the top). */
  function isCheckFrame(frame) {
    return /challenges\.cloudflare\.com|hcaptcha\.com|\/recaptcha\/|recaptcha\.net/i.test(frame.src || '');
  }

  function captchaKind() {
    const shown = (el) => {
      if (!el || !el.getClientRects().length) return false;
      const style = getComputedStyle(el);
      const box = el.getBoundingClientRect();
      return style.visibility !== 'hidden' && style.display !== 'none' && box.width > 30 && box.height > 30;
    };
    const frames = Array.from(document.querySelectorAll('iframe')).filter(shown);
    const from = (pattern) => frames.some((frame) => pattern.test(frame.src || ''));
    if (from(/hcaptcha\.com/i)) return 'hcaptcha';
    // Its check box (anchor, unless invisible), or its picture puzzle (bframe) once it shows.
    if (frames.some((frame) => /\/recaptcha\/(api2|enterprise)\/anchor/i.test(frame.src || '') && !/size=invisible/i.test(frame.src || '')) ||
      from(/\/recaptcha\/(api2|enterprise)\/bframe/i)) return 'recaptcha';
    if (from(/challenges\.cloudflare\.com/i) || document.querySelector('#challenge-form, #challenge-stage, .cf-turnstile')) return 'cloudflare';
    if (from(/arkoselabs\.com|funcaptcha/i)) return 'arkose';
    if (document.querySelector('.geetest_holder, .geetest_panel, [class^="geetest_"]')) return 'geetest';
    const field = Array.from(document.querySelectorAll('input')).find((input) => /captcha/i.test((input.name || '') + ' ' + (input.id || '')) && shown(input.parentElement || input));
    const picture = Array.from(document.querySelectorAll('img')).find((img) => /captcha/i.test((img.src || '') + ' ' + (img.alt || '') + ' ' + (img.id || '')) && shown(img));
    if (field || picture) return 'picture';
    return '';
  }

  // The check box of the page's CAPTCHA (reCAPTCHA's, hCaptcha's or Cloudflare's), brought into view:
  // where to touch it, in the web engine's pixels. Its frame is another site's, so it is pressed by a
  // touch where its box is drawn (a little in from its left edge, halfway down), as a finger would.
  function captchaBox() {
    const frames = Array.from(document.querySelectorAll('iframe')).filter((frame) => frame.getClientRects().length);
    const box = frames.find((frame) => /\/recaptcha\/(api2|enterprise)\/anchor/i.test(frame.src) && !/size=invisible/i.test(frame.src)) ||
      frames.find((frame) => /hcaptcha\.com/i.test(frame.src) && /frame=checkbox/i.test(frame.src)) ||
      frames.find((frame) => /challenges\.cloudflare\.com/i.test(frame.src)) ||
      // Cloudflare draws its frame inside a closed shadow root: the box that holds it stands for it.
      Array.from(document.querySelectorAll('.cf-turnstile, [data-sitekey]')).find((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 100 && rect.height > 40 && rect.height < 200;
      });
    if (!box) return JSON.stringify({ found: false });
    box.scrollIntoView({ block: 'center', inline: 'nearest' });
    const rect = box.getBoundingClientRect();
    const viewport = window.visualViewport || { offsetLeft: 0, offsetTop: 0, scale: 1 };
    const ratio = (window.devicePixelRatio || 1) * (viewport.scale || 1);
    const x = rect.left + Math.min(30, rect.width / 2);
    const y = rect.top + Math.min(rect.height / 2, 40);
    return JSON.stringify({
      found: true,
      x: (x - viewport.offsetLeft) * ratio, y: (y - viewport.offsetTop) * ratio,
      // hCaptcha's own address names reCAPTCHA too (recaptchacompat): it is asked first.
      kind: /hcaptcha\.com/i.test(box.src || '') ? 'hcaptcha' : /recaptcha/i.test(box.src || '') ? 'recaptcha' : 'cloudflare',
    });
  }

  // What came of pressing it: passed (its answer is filled in for the form), or a puzzle showing.
  function captchaState() {
    const answered = Array.from(document.querySelectorAll(
      'textarea[name="g-recaptcha-response"], textarea[name="h-captcha-response"], input[name="cf-turnstile-response"]'))
      .some((field) => field.value && field.value.length > 20) ||
      Array.from(document.querySelectorAll('iframe[data-hcaptcha-response]')).some((frame) => (frame.getAttribute('data-hcaptcha-response') || '').length > 20);
    const puzzle = Array.from(document.querySelectorAll('iframe')).some((frame) => {
      if (!/\/recaptcha\/(api2|enterprise)\/bframe/i.test(frame.src) && !(/hcaptcha\.com/i.test(frame.src) && /frame=challenge/i.test(frame.src))) return false;
      const rect = frame.getBoundingClientRect();
      const style = getComputedStyle(frame);
      const holder = frame.closest('div[style*="visibility"]');
      return rect.height > 150 && style.visibility !== 'hidden' && (!holder || getComputedStyle(holder).visibility !== 'hidden');
    });
    return JSON.stringify({ answered, puzzle });
  }

  // ── Frames from other sites ──
  // The page reader runs in every frame (the app puts it there as each document starts). A frame
  // from another site cannot be read from the page, so the page asks it, by message, for its lines,
  // and it gives them to the app with the frame's key; the app's actions on those lines come the same
  // way, through the page, and their answers go back to the app.
  let frameKey = 0;
  function sendFrameLines() {
    if (!frameKey || !window.AccessBrowserBridge || !window.AccessBrowserBridge.frameLines) return;
    const read = JSON.parse(extract());
    window.AccessBrowserBridge.frameLines(frameKey, JSON.stringify(read.lines));
  }
  if (window !== window.top) {
    window.addEventListener('message', (event) => {
      const data = event.data;
      if (!data || event.source !== window.parent) return;
      if (data.accessBrowserFrame) {
        frameKey = data.accessBrowserFrame;
        // So the page knows, from the browser itself (the message's origin), whose this frame is now.
        try { window.parent.postMessage({ accessBrowserOrigin: true }, '*'); } catch (error) { /* gone */ }
        sendFrameLines();
      } else if (data.accessBrowserCommand) {
        const command = data.accessBrowserCommand;
        let answer = null;
        try { answer = window.__accessBrowser[command.fn].apply(null, command.args || []); } catch (error) { answer = 'gone'; }
        if (window.AccessBrowserBridge && window.AccessBrowserBridge.frameReply) {
          window.AccessBrowserBridge.frameReply(command.req, JSON.stringify(answer === undefined ? null : answer));
        }
        // What the action changed is told as its lines again.
        setTimeout(sendFrameLines, 600);
      }
    });
  }

  // Each frame from another site's origin, as the browser told it with the frame's own message: a
  // command goes only to that origin, so a frame that has moved on to another site (or an ad's frame
  // the page put in its place) never receives it, and a saved password goes only to its own site.
  const frameOrigins = new WeakMap();
  window.addEventListener('message', (event) => {
    if (!event.data || !event.data.accessBrowserOrigin || !event.source) return;
    const frame = Array.from(document.querySelectorAll('iframe, frame')).find((candidate) => candidate.contentWindow === event.source);
    if (frame) frameOrigins.set(frame, event.origin);
  });

  // From the app: a command for the frame with [key] on this page, passed on to it.
  function toFrame(key, command) {
    const frame = element(key);
    if (!frame || !frame.contentWindow) return 'gone';
    const origin = frameOrigins.get(frame);
    if (!origin || origin === 'null') return 'gone';
    if (command.fn === 'fillLogin') {
      let host = '';
      try { host = new URL(origin).hostname; } catch (error) { return 'other site'; }
      if (siteOfHost(host) !== siteOfHost(String((command.args || [])[2] || ''))) return 'other site';
    }
    frame.contentWindow.postMessage({ accessBrowserCommand: command }, origin);
    return 'sent';
  }

  // The picture on a line, for reading the text in it: the element itself, one inside it, or the
  // first after it (images with no description are not lines of their own). A canvas is drawn out.
  function imageSource(id) {
    const target = element(id) || document.body;
    const isImage = (el) => el && /^(IMG|CANVAS|INPUT)$/.test(el.tagName) && (el.tagName !== 'INPUT' || el.type === 'image');
    let image = isImage(target) ? target : target.querySelector('img, canvas, input[type=image]');
    if (!image) {
      const all = Array.from(document.querySelectorAll('img, canvas, input[type=image]')).filter((el) => el.getClientRects().length);
      image = all.find((el) => target.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) || null;
    }
    if (!image) {
      const background = getComputedStyle(target).backgroundImage.match(/url\(["']?(.*?)["']?\)/);
      return JSON.stringify(background ? { src: new URL(background[1], document.baseURI).href, name: '' } : { error: 'none' });
    }
    const name = image.getAttribute('alt') || image.getAttribute('title') || '';
    if (image.tagName === 'CANVAS') {
      try { return JSON.stringify({ src: image.toDataURL('image/png'), name }); } catch (error) { return JSON.stringify({ error: 'protected' }); }
    }
    return JSON.stringify({ src: image.currentSrc || image.src, name });
  }

  // The page's feeds: its alternate RSS and Atom links, and links to .rss files, as [title, address].
  function feedLinks() {
    const found = Array.from(document.querySelectorAll(
      'link[rel~="alternate"][type*="rss"], link[rel~="alternate"][type*="atom"], a[href$=".rss"], a[type*="rss"], a[type*="atom"]'))
      .map((el) => [el.getAttribute('title') || collapse(el.textContent) || 'Feed', el.href]);
    return JSON.stringify(found.filter((pair, at) => pair[1] && found.findIndex((other) => other[1] === pair[1]) === at));
  }

  // Reader mode: the page's article alone. The element holding the most paragraph text, preferring
  // an article or main element, read as lines; null when nothing on the page looks like an article.
  function readerRoot() {
    const textIn = (element) => Array.from(element.querySelectorAll('p')).reduce((sum, p) => sum + collapse(p.textContent).length, 0);
    // Every element holding paragraphs: each paragraph's ancestors, and the marked article elements.
    const candidates = new Set(document.querySelectorAll('article, main, [role=main], [itemprop=articleBody]'));
    for (const p of document.querySelectorAll('p')) {
      for (let at = p.parentElement; at && at !== document.body; at = at.parentElement) candidates.add(at);
    }
    const scored = Array.from(candidates).map((element) => [element, textIn(element)]);
    const most = scored.reduce((best, [, text]) => Math.max(best, text), 0);
    if (most < 400) return null;
    // The tightest one with nearly all the article: least else in it (tabs, tool bars, side bars).
    let chosen = null;
    let chosenSize = Infinity;
    for (const [element, text] of scored) {
      if (text < most * 0.85) continue;
      const size = element.getElementsByTagName('*').length;
      if (size < chosenSize) { chosen = element; chosenSize = size; }
    }
    return chosen;
  }

  function extractReader() {
    const root = readerRoot();
    return root ? extract(root, true) : '';
  }

  // Focus mode: focus an element, and say what has focus now (and what is chosen inside it).
  // Focus the line's element; one that takes no focus (text, a cell) hands it to the first element
  // inside it or after it that does, as the keys would reach it.
  // A menu item that was gone when pressed: the menu closed as the page was given focus (OneDrive's
  // Create or upload). Its opener is pressed again, now that the page has focus, and then the item
  // with the same name in what opens.
  function pressWithin(openerId, text) {
    const opener = element(openerId);
    if (!opener) return 'gone';
    if (opener.getAttribute('aria-expanded') !== 'true') opener.click();
    setTimeout(() => {
      const candidates = Array.from(document.querySelectorAll('[role=menuitem], [role=menuitemradio], [role=menuitemcheckbox], [role=option], button, a[href]'));
      const match = candidates.find((el) => visible(el) && collapse(nameOf(el, true)) === text);
      if (match) match.click();
    }, 400);
    return 'opening';
  }

  // Before a press: the element itself given focus, nothing else (a menu keeps open while focus is in it).
  function focusForPress(id) {
    const target = element(id);
    if (!target) return 'gone';
    if (typeof target.focus === 'function') target.focus({ preventScroll: true });
    return document.activeElement === target ? 'focused' : 'not focusable';
  }

  function focusElement(id) {
    const target = element(id);
    if (!target) return 'gone';
    if (typeof target.focus === 'function') target.focus();
    if (document.activeElement === target) return 'focused';
    const focusable = 'a[href], button, input:not([type=hidden]), select, textarea, summary, [tabindex]:not([tabindex="-1"]), [contenteditable=""], [contenteditable=true]';
    const all = Array.from(document.querySelectorAll(focusable)).filter((el) => !el.disabled && el.getClientRects().length);
    const next = all.find((el) => target.contains(el) || (target.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING));
    if (next) {
      next.focus();
      if (document.activeElement === next) return 'focused next';
    }
    return 'not focusable';
  }

  function describeFocus() {
    let focused = document.activeElement;
    // Into frames from the same site.
    try {
      while (focused && (focused.tagName === 'IFRAME' || focused.tagName === 'FRAME') && focused.contentDocument) focused = focused.contentDocument.activeElement;
    } catch (error) { /* another site's frame */ }
    if (!focused || focused === document.body) return JSON.stringify({ speech: 'No focus', braille: 'no focus', editable: false });
    const active = focused.getAttribute('aria-activedescendant');
    const chosen = active ? focused.ownerDocument.getElementById(active) : null;
    const target = chosen || focused;
    const line = controlOf(target) || {
      role: target.getAttribute('role') || target.tagName.toLowerCase(),
      text: nameOf(target, true),
    };
    const roleWord = { edit: 'edit', combo: 'combo box', checkbox: 'check box', radio: 'radio button', button: 'button', a: 'link' }[line.role] || line.roleName || line.role;
    const states = [];
    if (line.checked === true) states.push('checked');
    if (line.checked === false) states.push('not checked');
    if (line.expanded === true) states.push('expanded');
    if (line.expanded === false) states.push('collapsed');
    if (target.getAttribute('aria-selected') === 'true') states.push('selected');
    const editable = line.role === 'edit';
    const secret = !!line.password || line.autofill === 'cc-number' || line.autofill === 'cc-csc';
    let value = editable ? (target.value !== undefined ? target.value : collapse(target.innerText)) : (line.value || '');
    if (line.password) value = '•'.repeat(value.length);
    const name = line.text || '';
    // Typing in a box is said by its echo, so its text is shown but not said each time.
    const speech = [name, roleWord, editable ? '' : value].concat(states).filter(Boolean).join(', ');
    const braille = [roleWord, name + (value ? ': ' + value : '')].concat(states).filter(Boolean).join(' ');
    return JSON.stringify({ speech: speech || roleWord, braille, editable, secret });
  }

  // Audio and video on the page (and in frames from the same site): the one playing, else the first.
  function media(command) {
    const all = [];
    const gather = (doc) => {
      all.push(...doc.querySelectorAll('video, audio'));
      for (const frame of doc.querySelectorAll('iframe')) {
        try { if (frame.contentDocument) gather(frame.contentDocument); } catch (error) { /* another site's frame */ }
      }
    };
    gather(document);
    if (!all.length) return document.querySelector('iframe[src*="youtube"], iframe[src*="vimeo"]') ? 'in another site frame' : 'none';
    const player = all.find((m) => !m.paused) || all.find((m) => m.duration > 0) || all[0];
    const time = (seconds) => {
      if (!isFinite(seconds)) return 'live';
      const whole = Math.floor(seconds);
      return Math.floor(whole / 60) + ':' + String(whole % 60).padStart(2, '0');
    };
    let playing = !player.paused;
    switch (command) {
      case 'toggle':
        if (player.paused) {
          const started = player.play();
          if (started && started.catch) started.catch(() => {});
          playing = true;
        } else {
          player.pause();
          playing = false;
        }
        break;
      case 'back': player.currentTime = Math.max(0, player.currentTime - 10); break;
      case 'forward': player.currentTime = Math.min(player.duration || Infinity, player.currentTime + 10); break;
      case 'restart': player.currentTime = 0; break;
      case 'faster': {
        const speeds = [1, 1.25, 1.5, 2, 0.75];
        player.playbackRate = speeds[(speeds.indexOf(player.playbackRate) + 1) % speeds.length];
        break;
      }
    }
    const kind = player.tagName === 'VIDEO' ? 'Video' : 'Audio';
    return kind + ' ' + (playing ? 'playing' : 'paused') + ', ' + time(player.currentTime) + ' of ' + time(player.duration) +
      (player.playbackRate !== 1 ? ', speed ' + player.playbackRate : '');
  }

  function element(id) {
    const found = nodes.get(id);
    return found && found.isConnected ? found : null;
  }

  let lastLines = [];

  // A link to a place on this same page ("Skip to content", a table of contents): the line it leads
  // to, as an index into the lines last read, or -1 when the place has no line of its own.
  function anchorLine(link) {
    if (!link || link.tagName !== 'A' || !link.hash) return null;
    let url;
    try { url = new URL(link.href); } catch (error) { return null; }
    if (url.origin + url.pathname + url.search !== location.origin + location.pathname + location.search) return null;
    const name = safeDecode(link.hash.slice(1));
    const place = document.getElementById(name) || document.getElementsByName(name)[0];
    if (!place) return -1;
    return lastLines.findIndex((line) => {
      const el = nodes.get(line.id);
      return el && (place === el || place.contains(el) || (place.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING));
    });
  }

  function activate(id) {
    const target = element(id);
    if (!target) return 'gone';
    const inPage = anchorLine(target.closest ? target.closest('a[href]') : null);
    target.scrollIntoView({ block: 'center' });
    if (target.matches('h1, h2, h3, h4, h5, h6, [role=heading]')) {
      const link = findDeep(target, 'a[href]');
      const pressed = link || findDeep(target, 'button, [role=button], summary');
      if (pressed) {
        if (!link && typeof pressed.focus === 'function') pressed.focus({ preventScroll: true });
        pressed.click();
        return 'clicked';
      }
      return 'none';
    }
    if (typeof target.focus === 'function') target.focus({ preventScroll: true });
    target.click();
    return inPage === null ? 'clicked' : 'anchor:' + inPage;
  }

  // A combo box drawn by the page (Zendesk's, React Select's): its list opens on a click and closes
  // the moment the page loses focus, which the BrailleSense's own screens take from it. So its options
  // are read while it is open and chosen in a list of the device's own, then picked on the page.
  function comboListOf(target) {
    const owners = [target].concat(Array.from(target.querySelectorAll('[aria-controls], [aria-owns]')));
    for (const owner of owners) {
      const ids = (owner.getAttribute('aria-controls') || owner.getAttribute('aria-owns') || '').split(/\s+/).filter(Boolean);
      for (const listId of ids) {
        const list = document.getElementById(listId);
        if (list) return list;
      }
    }
    return null;
  }

  function comboOptions(target) {
    const list = comboListOf(target);
    return list ? Array.from(list.querySelectorAll('[role=option]')).filter((option) => option.getAttribute('aria-disabled') !== 'true') : [];
  }

  function optionText(option) {
    return collapse(textOf(option) || nameOf(option, true)).slice(0, 200);
  }

  function openCombo(id) {
    const target = element(id);
    if (!target) return 'gone';
    if (target.getAttribute('aria-expanded') !== 'true') {
      target.scrollIntoView({ block: 'center' });
      if (typeof target.focus === 'function') target.focus({ preventScroll: true });
      target.click();
    }
    return 'opened';
  }

  function comboChoices(id) {
    const target = element(id);
    if (!target) return JSON.stringify(null);
    const options = comboOptions(target);
    return JSON.stringify({
      options: options.map(optionText),
      selected: options.findIndex((option) => option.getAttribute('aria-selected') === 'true'),
    });
  }

  // The option at [index] (or, should the list have changed, the one reading [text]) pressed as a
  // pointer would; the list opened again first if it has closed.
  function pickCombo(id, index, text) {
    const target = element(id);
    if (!target) return 'gone';
    const pick = () => {
      const options = comboOptions(target);
      const option = options.find((candidate) => optionText(candidate) === text) || options[index];
      if (!option) return false;
      option.scrollIntoView({ block: 'nearest' });
      for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
        option.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
      }
      option.click();
      return true;
    };
    if (target.getAttribute('aria-expanded') === 'true' && pick()) return 'picked';
    if (typeof target.focus === 'function') target.focus({ preventScroll: true });
    target.click();
    setTimeout(pick, 400);
    return 'opening';
  }

  function closeCombo(id) {
    const target = element(id);
    if (target && target.getAttribute('aria-expanded') === 'true') {
      target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true }));
      if (target.getAttribute('aria-expanded') === 'true') target.click();
    }
    return 'closed';
  }

  // Enter on a line of text: the element the page made clickable around it (an onclick, Google's
  // jsaction, a row or option or link role, a tab stop) is pressed; 'none' when it has none.
  function activateText(id) {
    const target = element(id);
    if (!target) return 'gone';
    const owner = target.closest('a[href], button, [onclick], [jsaction*="click:"], [role=link], [role=button], [role=option], ' +
      '[role=row], [role=gridcell], [role=menuitem], [role=tab], [role=treeitem], [tabindex]:not([tabindex="-1"])');
    let pressed = owner && owner !== document.body && owner !== document.documentElement ? owner : null;
    // Else the outermost element around it showing the hand pointer, a few levels up at most.
    for (let at = target, level = 0; !pressed && at && at !== document.body && level < 6; at = at.parentElement, level++) {
      if (pointerTarget(at)) pressed = at;
    }
    if (!pressed) return 'none';
    pressed.scrollIntoView({ block: 'center' });
    if (typeof pressed.focus === 'function') pressed.focus({ preventScroll: true });
    pressed.click();
    return 'clicked';
  }

  function setValue(id, value, submit) {
    const target = element(id);
    if (!target) return 'gone';
    target.focus({ preventScroll: true });
    if (target.isContentEditable && !('value' in target)) {
      target.textContent = value;
    } else {
      // The prototype's setter, so frameworks that watch the value hear the change.
      const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(target), 'value');
      if (descriptor && descriptor.set) descriptor.set.call(target, value); else target.value = value;
    }
    target.dispatchEvent(new Event('input', { bubbles: true }));
    target.dispatchEvent(new Event('change', { bubbles: true }));
    if (!submit) return 'set';
    // Outside a form only a real key press reaches the page's script (a made-up one is ignored by
    // Google's sign-in): the browser presses Enter itself.
    if (!target.form) return 'press enter';
    // Enter here also finishes each box, so a form is sent only once its other boxes are filled in:
    // a suggestion chosen in the first box, then Enter, sent the form half done. A login form is
    // still sent from its password box once the user name is in.
    const empty = emptyFieldsBeside(target);
    if (empty > 0) return 'more:' + empty;
    const keyInit = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
    const proceed = target.dispatchEvent(new KeyboardEvent('keydown', keyInit));
    target.dispatchEvent(new KeyboardEvent('keypress', keyInit));
    target.dispatchEvent(new KeyboardEvent('keyup', keyInit));
    if (proceed && target.form) {
      // The form's own submit button is clicked, as Enter does, so a page listening on it hears it.
      const button = defaultButton(target.form);
      if (button) button.click();
      else if (typeof target.form.requestSubmit === 'function') target.form.requestSubmit(); else target.form.submit();
      return 'submitted';
    }
    return 'set';
  }

  function select(id, index) {
    const target = element(id);
    if (!target || target.tagName !== 'SELECT') return 'gone';
    target.selectedIndex = index;
    target.dispatchEvent(new Event('input', { bubbles: true }));
    target.dispatchEvent(new Event('change', { bubbles: true }));
    return 'set';
  }

  // Changes to the page are told to the app, a moment after they settle.
  // Alerts and status messages (live regions) are told to the app as they change, to be said.
  let liveTimer = 0;
  const liveTexts = new Set();
  function liveRegionOf(node) {
    const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    if (!element) return null;
    const region = element.closest('[aria-live], [role=alert], [role=status], [role=log]');
    if (!region || region.getAttribute('aria-live') === 'off') return null;
    // A message the page keeps hidden until it wants it (Google keeps "Something went wrong" ready
    // in one) is not said while it is hidden.
    if (!region.getClientRects().length || region.closest('[aria-hidden=true]') || isInvisible(getComputedStyle(region))) return null;
    return region;
  }
  // How far a progress bar is, 0 to 100; null when it shows no amount (busy).
  function progressOf(element) {
    let value; let min = 0; let max = 100;
    if (element.tagName === 'PROGRESS') {
      if (!element.hasAttribute('value')) return null;
      value = element.value; max = element.max || 1;
    } else {
      const now = element.getAttribute('aria-valuenow');
      if (now === null || now === '') return null;
      value = parseFloat(now);
      min = parseFloat(element.getAttribute('aria-valuemin') || '0');
      max = parseFloat(element.getAttribute('aria-valuemax') || '100');
    }
    if (!isFinite(value) || !(max > min)) return null;
    return Math.max(0, Math.min(100, Math.round((value - min) * 100 / (max - min))));
  }

  // A progress bar that moved is told to the app, which says it as the person's option asks.
  function progressMoved(element) {
    if (!(element.tagName === 'PROGRESS' || element.getAttribute('role') === 'progressbar')) return;
    if (!window.AccessBrowserBridge || !window.AccessBrowserBridge.progress) return;
    const percent = progressOf(element);
    if (percent === null || !element.getClientRects().length) return;
    // A video or audio player's position, moving as it plays, is not progress to be told.
    if (Array.from(document.querySelectorAll('video, audio')).some((media) => !media.paused)) return;
    if (element.closest('[class*=player], [class*=video], [class*=audio], [class*=media]')) return;
    window.AccessBrowserBridge.progress(String(idOf(element)), percent, nameOf(element, false) || '');
  }

  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      if (mutation.type === 'attributes') {
        if (mutation.attributeName === 'aria-valuenow' || mutation.attributeName === 'value') progressMoved(mutation.target);
        continue;
      }
      const region = liveRegionOf(mutation.target);
      if (!region) continue;
      // Only what shows of it: a hidden template inside holds words never meant to be read.
      const added = Array.from(mutation.addedNodes || []).map((node) => node.nodeType === Node.ELEMENT_NODE ? textOf(node) : collapse(node.textContent)).filter(Boolean).join(' ');
      const text = added || (mutation.type === 'characterData' ? collapse(mutation.target.data) : textOf(region));
      if (text) liveTexts.add(text.slice(0, 300));
    }
    if (liveTexts.size) {
      clearTimeout(liveTimer);
      liveTimer = setTimeout(() => {
        const said = Array.from(liveTexts).join('. ');
        liveTexts.clear();
        if (window.AccessBrowserBridge) window.AccessBrowserBridge.live(said);
      }, 300);
    }
    clearTimeout(changeTimer);
    changeTimer = setTimeout(() => {
      if (window.AccessBrowserBridge) window.AccessBrowserBridge.changed();
    }, 800);
  });
  function observeChanges(root) {
    observer.observe(root, {
      childList: true, subtree: true, characterData: true,
      attributes: true, attributeFilter: ['aria-expanded', 'aria-checked', 'aria-hidden', 'hidden', 'open', 'aria-selected', 'aria-pressed', 'aria-valuenow', 'value'],
    });
  }
  if (document.documentElement) observeChanges(document.documentElement);

  function setField(field, value) {
    const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value');
    if (descriptor && descriptor.set) descriptor.set.call(field, value); else field.value = value;
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // A field a person can see: autofill fills only these. A page can hide extra fields from sight
  // (no size, moved off the page, see-through) so a profile, card or login fills them unseen.
  function visible(field) {
    const style = getComputedStyle(field);
    if (field.disabled || field.type === 'hidden' || style.display === 'none' || style.visibility === 'hidden') return false;
    // A drop-down list is often made see-through over a box drawn in its place: it is still the one seen.
    if (Number(style.opacity) < 0.1 && field.tagName !== 'SELECT') return false;
    const rect = field.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    return rect.right + window.scrollX > 0 && rect.bottom + window.scrollY > 0;
  }

  // The visible password field and the text or email field before it: the login form.
  function loginFields() {
    const all = Array.from(document.querySelectorAll('input')).filter(visible);
    const password = all.find((field) => field.type === 'password');
    if (!password) return null;
    const before = all.slice(0, all.indexOf(password)).reverse();
    const user = before.find((field) => ['text', 'email', 'tel', ''].includes((field.getAttribute('type') || '').toLowerCase()));
    return { password, user };
  }

  // A host's site, as a saved login is matched: its last two names ("apple.com" for
  // "idmsa.apple.com"), or three under a country's own second level ("bbc.co.uk").
  function siteOfHost(host) {
    const parts = String(host || '').toLowerCase().replace(/^www\./, '').split('.');
    if (parts.length <= 2) return parts.join('.');
    const last = parts[parts.length - 1];
    const second = parts[parts.length - 2];
    return parts.slice(last.length === 2 && second.length <= 3 ? -3 : -2).join('.');
  }

  // [site]: the saved login's; a frame from another site (an advert, a page's embed) is never given it.
  function fillLogin(user, password, site) {
    if (site && siteOfHost(location.hostname) !== siteOfHost(site)) return 'other site';
    const fields = loginFields();
    if (!fields) return 'none';
    if (fields.user && user) setField(fields.user, user);
    setField(fields.password, password);
    fields.password.focus({ preventScroll: true });
    return 'filled';
  }

  // What the page's login form holds now, for offering to save it.
  function loginValues() {
    const fields = loginFields();
    if (!fields || !fields.password.value) return '';
    return JSON.stringify({ user: fields.user ? fields.user.value : '', password: fields.password.value });
  }

  // A checkout form's card fields. The security code is recognised only so it is never remembered.
  const CARD_PATTERNS = [
    ['cc-csc', /cvv|cvc|csc|card.?code|security.?code/i],
    ['cc-number', /card.?(number|num|no)|cc.?(number|num)|cardnumber|credit.?card|debit.?card/i],
    ['cc-name', /name.?on.?card|card.?holder|holder.?name|cc.?name/i],
    ['cc-exp-month', /exp\w*.?(month|mm)\b|cc.?month|card.?month/i],
    ['cc-exp-year', /exp\w*.?(year|yy)|cc.?year|card.?year/i],
    ['cc-exp', /expir|exp.?date|mm.?\/?.?yy|cc.?exp/i],
  ];

  const PROFILE_PATTERNS = [
    ['given-name', /first.?name|given|fname|forename/i], ['family-name', /last.?name|surname|family|lname/i],
    ['email', /e.?mail/i], ['tel', /phone|tel|mobile/i], ['address-line2', /address.?(line)?.?2|apt|suite|unit/i],
    ['address-line1', /address|street|addr/i], ['address-level2', /city|town|locality/i],
    ['address-level1', /state|province|region|county/i], ['postal-code', /zip|postal|postcode/i],
    ['country', /country/i], ['organization', /company|organi[sz]ation|business/i],
  ];

  // What a field asks for, as the autofill profile names it: its autocomplete hint, else its
  // name, id, label or placeholder. 'username' and 'password' are a login's.
  function autofillKeyOf(field) {
    const type = (field.getAttribute('type') || '').toLowerCase();
    const hint = (field.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/).pop();
    if (type === 'password' || hint === 'current-password' || hint === 'new-password') return 'password';
    if (hint === 'username') return 'username';
    if (hint && hint !== 'on' && hint !== 'off') return hint;
    if (type === 'email') return 'email';
    if (type === 'tel') return 'tel';
    const words = [field.name, field.id, field.getAttribute('aria-label'), field.getAttribute('placeholder'),
      field.labels && field.labels.length ? field.labels[0].textContent : ''].join(' ');
    // A one-time code is never remembered or suggested again.
    if (/\botp\b|_otp|otp_|one.?time|verification.?code|security.?code|auth.?code|2fa|totp|passcode|sms.?code/i.test(words)) return 'one-time-code';
    if (/user.?name|login|account|user.?id/i.test(words)) return 'username';
    if (/full.?name|your name|^\s*name\s*$/i.test(words)) return 'name';
    const card = CARD_PATTERNS.find(([, pattern]) => pattern.test(words));
    if (card) return card[0];
    const match = PROFILE_PATTERNS.find(([, pattern]) => pattern.test(words));
    return match ? match[0] : '';
  }

  // Fills a checkout form's card fields from a saved card: the number, the name, and the expiry in
  // whatever shape the form asks (one field MM/YY, or a month and a year, typed or chosen). The
  // security code is left for the person. Gives how many were filled, and whether a code is asked.
  function fillCard(card) {
    let filled = 0;
    let code = false;
    const fields = Array.from(document.querySelectorAll('input, select')).filter(visible);
    const choose = (field, wanted) => {
      const options = Array.from(field.options);
      const index = options.findIndex((option) => wanted.some((value) =>
        option.value.trim() === value || option.text.trim() === value || option.text.trim().toLowerCase().startsWith(value.toLowerCase())));
      if (index < 0) return false;
      field.selectedIndex = index;
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    };
    const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    for (const field of fields) {
      const key = autofillKeyOf(field);
      if (!key.startsWith('cc-')) continue;
      const max = Number(field.getAttribute('maxlength')) || 0;
      const month = card.month;
      const shortYear = card.year.slice(-2);
      let done = false;
      switch (key) {
        case 'cc-number': setField(field, card.number); done = true; break;
        case 'cc-name': setField(field, card.name); done = !!card.name; break;
        case 'cc-given-name': setField(field, card.name.split(' ')[0] || ''); done = !!card.name; break;
        case 'cc-family-name': setField(field, card.name.split(' ').slice(1).join(' ')); done = !!card.name; break;
        case 'cc-exp-month':
          done = field.tagName === 'SELECT' ? choose(field, [month, String(Number(month)), months[Number(month) - 1]]) : (setField(field, month), true);
          break;
        case 'cc-exp-year':
          done = field.tagName === 'SELECT' ? choose(field, [card.year, shortYear]) : (setField(field, max === 2 ? shortYear : card.year), true);
          break;
        case 'cc-exp':
          setField(field, max >= 7 ? month + '/' + card.year : month + '/' + shortYear);
          done = true;
          break;
        case 'cc-csc': code = true; break;
      }
      if (done) filled++;
    }
    return JSON.stringify({ filled, code });
  }

  // The card the person typed on the page, to offer to save: number, name, month and year.
  function cardValues() {
    const found = { number: '', name: '', month: '', year: '' };
    for (const field of Array.from(document.querySelectorAll('input, select')).filter(visible)) {
      const key = autofillKeyOf(field);
      const value = field.tagName === 'SELECT' ? (field.value || '') : field.value;
      if (!value) continue;
      if (key === 'cc-number') found.number = value;
      if (key === 'cc-name') found.name = value;
      if (key === 'cc-exp-month') found.month = value;
      if (key === 'cc-exp-year') found.year = value;
      if (key === 'cc-exp') {
        const parts = value.split(/[^0-9]+/).filter(Boolean);
        if (parts.length >= 2) { found.month = parts[0]; found.year = parts[1]; }
      }
    }
    return JSON.stringify(found);
  }

  // Fills empty fields from the profile, by their autocomplete hint, else by their name or label.
  function fillProfile(profile) {
    let filled = 0;
    const fields = Array.from(document.querySelectorAll('input, select, textarea')).filter(visible);
    for (const field of fields) {
      const type = (field.getAttribute('type') || '').toLowerCase();
      if (['password', 'checkbox', 'radio', 'submit', 'button', 'file', 'image', 'reset'].includes(type)) continue;
      if (field.value && field.tagName !== 'SELECT') continue;
      const hint = (field.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/).pop();
      let key = hint && profile[hint] !== undefined ? hint : null;
      if (!key && hint === 'name' && profile['given-name']) {
        setField(field, [profile['given-name'], profile['family-name']].filter(Boolean).join(' '));
        filled++;
        continue;
      }
      if (!key) {
        const words = [field.name, field.id, field.getAttribute('aria-label'), field.getAttribute('placeholder'),
          field.labels && field.labels.length ? field.labels[0].textContent : ''].join(' ');
        const match = PROFILE_PATTERNS.find(([, pattern]) => pattern.test(words));
        key = match ? match[0] : null;
      }
      const value = key ? profile[key] : '';
      if (!value) continue;
      if (field.tagName === 'SELECT') {
        const index = Array.from(field.options).findIndex((option) =>
          option.text.trim().toLowerCase() === value.toLowerCase() || option.value.toLowerCase() === value.toLowerCase());
        if (index < 0) continue;
        field.selectedIndex = index;
        field.dispatchEvent(new Event('change', { bubbles: true }));
      } else {
        setField(field, value);
      }
      filled++;
    }
    return String(filled);
  }

  // A passkey asked for (navigator.credentials get or create with publicKey): its start and outcome
  // are told to the app, which says them, since the system's passkey sheet may say nothing itself.
  (function watchPasskeys() {
    const credentials = navigator.credentials;
    if (!credentials || credentials.__accessBrowserWatched) return;
    const wrap = (kind) => {
      const original = credentials[kind] && credentials[kind].bind(credentials);
      if (!original) return;
      credentials[kind] = (options) => {
        const isPasskey = options && options.publicKey;
        if (!isPasskey || !window.AccessBrowserBridge) return original(options);
        // A sign-in page that only offers its passkey in the background (conditional mediation) is not announced.
        const quiet = options.mediation === 'conditional';
        if (!quiet) window.AccessBrowserBridge.passkey(kind, 'started');
        return original(options).then((result) => {
          if (!quiet) window.AccessBrowserBridge.passkey(kind, 'done');
          return result;
        }, (error) => {
          if (!quiet) window.AccessBrowserBridge.passkey(kind, (error && error.name || 'Error') + ': ' + (error && error.message || ''));
          throw error;
        });
      };
    };
    wrap('get');
    wrap('create');
    try { Object.defineProperty(credentials, '__accessBrowserWatched', { value: true }); } catch (error) { /* frozen */ }
  })();

  // ── Where am I, and checking a form ──
  // The landmarks around the line's element, innermost first, and its place in a list.
  function whereAmI(id) {
    const target = element(id);
    if (!target) return JSON.stringify({});
    const marks = [];
    let list = null;
    for (let at = target; at && at !== document.body && at !== document.documentElement; at = at.parentElement) {
      const landmark = landmarkOf(at);
      if (landmark) marks.push([landmark, nameOf(at, false)].filter(Boolean).join(' '));
      if (!list && (at.tagName === 'LI' || at.getAttribute('role') === 'listitem') && at.parentElement) {
        const items = Array.from(at.parentElement.children).filter((child) => child.tagName === 'LI' || child.getAttribute('role') === 'listitem');
        list = { index: items.indexOf(at) + 1, count: items.length };
      }
    }
    return JSON.stringify({ marks, list });
  }

  // The fields of the page's forms that would stop it being sent: required and still empty, or marked
  // wrong by the page (aria-invalid, its own message) or by the browser's own checks.
  function checkForm() {
    const fields = Array.from(document.querySelectorAll('input, select, textarea, [role=textbox], [role=combobox], [role=checkbox], [role=radiogroup]'))
      .filter((field) => field.getClientRects().length && !field.disabled && (field.getAttribute('type') || '').toLowerCase() !== 'hidden');
    const radiosSeen = new Set();
    const problems = [];
    for (const field of fields) {
      const type = (field.getAttribute('type') || '').toLowerCase();
      if (type === 'radio') {
        if (!field.name || radiosSeen.has(field.name)) continue;
        radiosSeen.add(field.name);
      }
      const name = nameOf(field, false) || guessName(field) || 'Unnamed field';
      const required = field.required || field.getAttribute('aria-required') === 'true';
      let empty;
      if (type === 'checkbox') empty = !field.checked;
      else if (type === 'radio') empty = !Array.from(document.getElementsByName(field.name)).some((radio) => radio.checked);
      else if ('value' in field) empty = !String(field.value || '').trim();
      else empty = !collapse(field.textContent);
      const invalid = field.getAttribute('aria-invalid') === 'true' || (typeof field.checkValidity === 'function' && !field.checkValidity());
      if (!(required && empty) && !invalid) continue;
      const errorIds = (field.getAttribute('aria-errormessage') || '') + ' ' + (invalid ? field.getAttribute('aria-describedby') || '' : '');
      const pageSays = collapse(errorIds.split(/\s+/).filter(Boolean).map((ref) => {
        const said = document.getElementById(ref);
        return said ? textOf(said) : '';
      }).join(' '));
      const problem = required && empty ? (type === 'checkbox' ? 'required, not checked' : type === 'radio' ? 'required, nothing chosen' : 'required, empty')
        : pageSays || field.validationMessage || 'marked as wrong';
      problems.push({ id: idOf(field), name, problem: required && empty && pageSays ? problem + ': ' + pageSays : problem });
    }
    // Required choices marked only on their group: named by the group, once each.
    const listed = new Set(problems.map((problem) => problem.id));
    for (const choice of unansweredChoices(document, null)) {
      const id = idOf(choice.field);
      if (!listed.has(id)) problems.push({ id, name: choice.name, problem: 'required, ' + choice.kind });
    }
    return JSON.stringify(problems);
  }

  // ── Calls (Meet, Zoom, Messenger in the browser) ──
  // The microphone and camera a page opened, watched: the app is told when a call's audio starts and
  // ends (to send it to the speaker), and can turn the microphone or camera off and on.
  const callTracks = new Set();
  // Whether this page opened a microphone or camera at all: no call, no call buttons pressed (a video's Mute is not one).
  let callStarted = false;
  function callChanged() {
    callTracks.forEach((track) => { if (track.readyState !== 'live') callTracks.delete(track); });
    const audio = Array.from(callTracks).some((track) => track.kind === 'audio');
    if (window.AccessBrowserBridge && window.AccessBrowserBridge.callAudio) window.AccessBrowserBridge.callAudio(audio);
  }
  (function watchCalls() {
    const media = navigator.mediaDevices;
    if (!media || !media.getUserMedia || media.__accessBrowserCalls) return;
    const original = media.getUserMedia.bind(media);
    media.getUserMedia = (constraints) => original(constraints).then((stream) => {
      if (stream.getTracks().length) callStarted = true;
      stream.getTracks().forEach((track) => {
        callTracks.add(track);
        track.addEventListener('ended', callChanged);
        // A track the page stops says nothing of it ('ended' is only for the far end): told here.
        const stop = track.stop.bind(track);
        track.stop = () => { stop(); setTimeout(callChanged, 0); };
      });
      callChanged();
      return stream;
    });
    try { Object.defineProperty(media, '__accessBrowserCalls', { value: true }); } catch (error) { /* frozen */ }
  })();

  // A call's own microphone or camera button, by its name ("Turn off microphone", "Mute", "Stop video").
  const CALL_BUTTON = {
    microphone: /\b(un)?mute\b|microphone|\bmic\b/i,
    camera: /camera|\bvideo\b|webcam/i,
  };
  const NOT_THE_BUTTON = /settings|options|more|select|choose|test|share|devices?\b|participants?|everyone|all\b/i;

  function callButton(kind) {
    const label = (el) => collapse(nameOf(el, true) + ' ' + (el.getAttribute('data-tooltip') || ''));
    return Array.from(document.querySelectorAll('button, [role=button], [role=switch]'))
      .filter((el) => el.getClientRects().length && !el.disabled && el.getAttribute('aria-disabled') !== 'true')
      .find((el) => CALL_BUTTON[kind].test(label(el)) && !NOT_THE_BUTTON.test(label(el))) || null;
  }

  function liveTracks(kind) {
    return Array.from(callTracks).filter((track) => track.readyState === 'live' && track.kind === (kind === 'microphone' ? 'audio' : 'video'));
  }

  // The microphone or camera turned over: by the call's own button, so everyone in the call sees it
  // muted, else by the track itself. Gives how, and the button's number to ask its state by.
  function callToggle(kind) {
    if (!callStarted) return JSON.stringify({ by: 'none', call: false });
    const button = callButton(kind);
    if (button) {
      button.click();
      return JSON.stringify({ by: 'button', id: idOf(button) });
    }
    const tracks = liveTracks(kind);
    if (!tracks.length) return JSON.stringify({ by: 'none', call: Array.from(callTracks).some((track) => track.readyState === 'live') });
    const on = !tracks[0].enabled;
    tracks.forEach((track) => { track.enabled = on; });
    return JSON.stringify({ by: 'tracks', on });
  }

  // On or off now: by what the button says it does next ("Unmute", "Turn on camera" mean it is off),
  // else by the track; null when nothing tells.
  function callState(kind, id) {
    const button = element(id) || callButton(kind);
    const pressed = button && button.getAttribute('aria-pressed');
    const said = button ? collapse(nameOf(button, true) + ' ' + (button.getAttribute('data-tooltip') || '')) : '';
    let on = null;
    if (/\bunmute\b|turn on|start (video|camera)|enable/i.test(said)) on = false;
    else if (/\bmute\b|turn off|stop (video|camera)|disable/i.test(said)) on = true;
    else if (pressed === 'true' || pressed === 'false') on = kind === 'microphone' ? pressed !== 'true' : pressed === 'true';
    else if (liveTracks(kind).length) on = liveTracks(kind)[0].enabled;
    return JSON.stringify({ on, tracks: liveTracks(kind).length });
  }

  // The product a shop's page is about: its schema.org Product data (the JSON-LD shops give search
  // engines), else its Open Graph product tags, else its main heading. Null when nothing says.
  function productInfo() {
    const products = [];
    const visit = (node) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) return node.forEach(visit);
      const type = [].concat(node['@type'] || []).map(String);
      if (type.some((t) => /Product|ProductGroup/i.test(t))) products.push(node);
      if (node['@graph']) visit(node['@graph']);
    };
    for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
      try { visit(JSON.parse(script.textContent)); } catch (error) { /* a page's broken data */ }
    }
    const meta = (name) => {
      const tag = document.querySelector(`meta[property="${name}"], meta[name="${name}"], meta[itemprop="${name}"]`);
      return tag ? (tag.getAttribute('content') || '').trim() : '';
    };
    const product = products[0];
    if (product) {
      let offers = [].concat(product.offers || (product.hasVariant && product.hasVariant[0] && product.hasVariant[0].offers) || [])[0] || {};
      if (offers.offers) offers = [].concat(offers.offers)[0] || offers;
      const price = offers.price || offers.lowPrice || (offers.priceSpecification && offers.priceSpecification.price) || meta('product:price:amount');
      const brand = product.brand && (product.brand.name || product.brand) || '';
      return JSON.stringify({
        name: collapse(String(product.name || '')), price: price ? String(price) : '',
        currency: offers.priceCurrency || meta('product:price:currency') || '', brand: typeof brand === 'string' ? brand : '',
      });
    }
    const ogType = meta('og:type');
    const price = meta('product:price:amount') || meta('og:price:amount') || meta('price');
    if (/product/i.test(ogType) || price) {
      return JSON.stringify({ name: meta('og:title') || collapse((document.querySelector('h1') || {}).textContent || ''),
        price, currency: meta('product:price:currency') || meta('og:price:currency') || '', brand: meta('product:brand') || '' });
    }
    return null;
  }

  // The page as it reads now, for reading offline: a copy without its scripts and frames, what is
  // hidden kept hidden (its style sheets may not load offline), and no password a field holds.
  function snapshot() {
    const copy = document.documentElement.cloneNode(true);
    const live = document.documentElement.getElementsByTagName('*');
    const copied = copy.getElementsByTagName('*');
    for (let at = 0; at < live.length && at < copied.length; at++) {
      const style = getComputedStyle(live[at]);
      if (style.display === 'none') copied[at].setAttribute('hidden', '');
      else if (isInvisible(style)) copied[at].style.visibility = 'hidden';
    }
    copy.querySelectorAll('script, noscript, iframe, frame, object, embed, link[rel=preload], link[rel=modulepreload], link[rel=prefetch]')
      .forEach((element) => element.remove());
    copy.querySelectorAll('input[type=password]').forEach((field) => field.removeAttribute('value'));
    return '<!DOCTYPE html>' + copy.outerHTML;
  }

  // ── Sign-in codes ──
  // The page's field for a one-time code: one marked or named for it, or a row of one-character boxes,
  // one per digit, as many sites draw it. Empty when the page asks for none.
  function codeFields() {
    const typed = ['text', 'tel', 'number', ''];
    const all = Array.from(document.querySelectorAll('input')).filter((field) =>
      visible(field) && !field.readOnly && field.getClientRects().length && typed.includes((field.getAttribute('type') || '').toLowerCase()));
    const boxes = all.filter((field) => field.maxLength === 1);
    if (boxes.length >= 4 && boxes.length <= 8) return boxes;
    const marked = all.find((field) => autofillKeyOf(field) === 'one-time-code');
    return marked ? [marked] : [];
  }

  function hasCodeField() {
    return codeFields().length > 0;
  }

  // [code] put in the code field (a digit to each box, if it is boxes), then sent with the form's own
  // button: how many fields were filled, the last one, and whether it was sent.
  function fillCode(code) {
    const fields = codeFields();
    if (!fields.length) return JSON.stringify({ filled: 0 });
    if (fields.length > 1) {
      fields.forEach((field, at) => {
        field.focus({ preventScroll: true });
        setField(field, code.charAt(at));
      });
    } else {
      fields[0].focus({ preventScroll: true });
      setField(fields[0], code);
    }
    const last = fields[fields.length - 1];
    let sent = false;
    const form = last.form;
    if (form) {
      const button = defaultButton(form);
      if (button) {
        button.click();
        sent = true;
      } else if (typeof form.requestSubmit === 'function') {
        form.requestSubmit();
        sent = true;
      }
    }
    return JSON.stringify({ filled: fields.length, id: idOf(last), sent });
  }

  // Fixed in place: a page's own script cannot put another in its stead, to claim a code field and be
  // offered the copied sign-in code, or to give the app lines of its own making.
  Object.defineProperty(window, '__accessBrowser', {
    value: Object.freeze({ madeFileText, documentIs, pressWithin, focusForPress, openCombo, comboChoices, pickCombo, closeCombo, whereAmI, checkForm, callToggle, callState, hasCodeField, fillCode, toFrame, activateText, captchaBox, captchaState, snapshot, extract, extractReader, activate, setValue, select, fillLogin, loginValues, fillProfile, focusElement, describeFocus, media, imageSource, feedLinks, fillCard, cardValues, productInfo }),
    writable: false, configurable: false, enumerable: false,
  });
})();
