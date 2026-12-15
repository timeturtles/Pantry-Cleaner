// Text box with a dropdown. Only items from the dropdown can be added,
// so the search never sees an ingredient it doesn't know.

export function combobox({ input, list, suggest, onPick }) {
  let options = [];
  let active = 0;

  function close() {
    options = [];
    list.hidden = true;
    list.replaceChildren();
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  }

  function highlight(index) {
    active = index;
    [...list.children].forEach((item, i) => item.setAttribute('aria-selected', String(i === index)));
    const current = list.children[index];
    if (!current) return;
    input.setAttribute('aria-activedescendant', current.id);
    current.scrollIntoView({ block: 'nearest' });
  }

  function pick(option) {
    input.value = '';
    close();
    onPick(option.names);
    input.focus();
  }

  function open() {
    if (!input.value.trim()) return close();
    options = suggest(input.value);

    const items = options.map((option, i) => {
      const item = document.createElement('li');
      item.id = `${list.id}-${i}`;
      item.setAttribute('role', 'option');

      const label = document.createElement('span');
      label.textContent = option.label;
      if (option.via) {
        const via = document.createElement('small');
        via.textContent = ` (${option.via})`;
        label.append(via);
      }
      const uses = document.createElement('small');
      uses.textContent = `${option.uses.toLocaleString()} recipes`;
      item.append(label, uses);

      item.addEventListener('pointerdown', (event) => event.preventDefault()); // keep focus in the box
      item.addEventListener('click', () => pick(option));
      return item;
    });

    if (!items.length) {
      const none = document.createElement('li');
      none.className = 'none';
      none.textContent = 'No matching ingredient. Try a simpler name.';
      items.push(none);
    }

    list.replaceChildren(...items);
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    input.removeAttribute('aria-activedescendant');
    if (options.length) highlight(0);
  }

  input.addEventListener('input', open);
  input.addEventListener('focus', open);
  input.addEventListener('blur', close);
  input.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Escape') return close();
    if (!options.length) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      highlight((active + step + options.length) % options.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      pick(options[active]);
    }
  });
}
