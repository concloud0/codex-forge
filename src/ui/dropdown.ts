export type DropdownItem = { value: string; label: string; meta?: string; disabled?: boolean };

export function nextDropdownIndex(currentIndex: number, key: string, options: Array<{ disabled?: boolean }>): number {
  const length = options.length;
  if (!length || !options.some((option) => !option.disabled)) return -1;
  const findFrom = (start: number, step: number, count = length) => {
    let index = start;
    for (let i = 0; i < count; i += 1) {
      if (index >= 0 && index < length && !options[index].disabled) return index;
      index = (index + step + length) % length;
    }
    return -1;
  };
  if (key === "Home") return findFrom(0, 1);
  if (key === "End") return findFrom(length - 1, -1);
  if (key === "ArrowDown") return findFrom((currentIndex + 1 + length) % length, 1);
  if (key === "ArrowUp") return findFrom((currentIndex - 1 + length) % length, -1);
  return currentIndex;
}

let dropdownSequence = 0;

export function createDropdown(container: HTMLElement, config: { label?: string; items?: DropdownItem[]; value?: string; onChange?: (value: string) => void }) {
  const id = `ui-select-menu-${++dropdownSequence}`;
  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "ui-select-trigger";
  trigger.setAttribute("aria-haspopup", "listbox");
  trigger.setAttribute("aria-expanded", "false");
  trigger.setAttribute("aria-controls", id);
  if (config.label) trigger.setAttribute("aria-label", config.label);
  const label = document.createElement("span");
  label.className = "ui-select-label";
  const meta = document.createElement("span");
  meta.className = "ui-select-meta";
  const chevron = document.createElement("span");
  chevron.className = "ui-select-chevron";
  chevron.innerHTML = '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="m3 4.5 3 3 3-3" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  trigger.append(label, meta, chevron);
  const menu = document.createElement("div");
  menu.className = "ui-select-menu";
  menu.id = id;
  menu.setAttribute("role", "listbox");
  menu.hidden = true;
  document.body.append(menu);
  container.replaceChildren(trigger);

  let items = [...(config.items ?? [])];
  let selectedValue = config.value ?? items.find((item) => !item.disabled)?.value ?? "";
  let activeIndex = -1;
  const enabledIndex = (value?: string) => items.findIndex((item) => item.value === value && !item.disabled);
  const initialActiveIndex = () => {
    const selected = enabledIndex(selectedValue);
    return selected >= 0 ? selected : items.findIndex((item) => !item.disabled);
  };
  let signature = "";
  let disabled = false;
  const itemId = (index: number) => `${id}-option-${index}`;
  const renderValue = () => {
    const selected = items.find((item) => item.value === selectedValue);
    label.textContent = selected?.label ?? "";
    meta.textContent = selected?.meta ?? "";
    meta.hidden = !selected?.meta;
    menu.querySelectorAll<HTMLElement>("[role=option]").forEach((node, index) => {
      node.setAttribute("aria-selected", String(items[index]?.value === selectedValue));
    });
  };
  const setActive = (index: number) => {
    activeIndex = menu.hidden ? -1 : index;
    menu.querySelectorAll<HTMLElement>("[role=option]").forEach((node, i) => node.classList.toggle("active", i === activeIndex));
    if (activeIndex >= 0) {
      trigger.setAttribute("aria-activedescendant", itemId(activeIndex));
      menu.querySelector<HTMLElement>(`#${itemId(activeIndex)}`)?.scrollIntoView({ block: "nearest" });
    } else trigger.removeAttribute("aria-activedescendant");
  };
  const position = () => {
    const rect = trigger.getBoundingClientRect();
    const viewportWidth = document.documentElement.clientWidth;
    const viewportHeight = window.innerHeight;
    const below = Math.max(0, viewportHeight - rect.bottom - 8);
    const above = Math.max(0, rect.top - 8);
    const naturalHeight = Math.min(260, menu.scrollHeight || items.length * 36);
    const upward = below < Math.min(naturalHeight, 120) && above > below;
    const available = upward ? above : below;
    const width = Math.min(Math.max(rect.width, 132), Math.max(0, viewportWidth - 16));
    const left = Math.min(Math.max(8, rect.left), Math.max(8, viewportWidth - width - 8));
    menu.style.left = `${left}px`;
    menu.style.width = `${width}px`;
    menu.style.maxHeight = `${Math.min(260, available)}px`;
    menu.style.top = `${upward ? Math.max(8, rect.top - Math.min(naturalHeight, available) - 4) : rect.bottom + 4}px`;
  };
  const close = (restoreFocus = false) => {
    if (menu.hidden) return;
    menu.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    setActive(-1);
    if (restoreFocus) trigger.focus();
  };
  const open = () => {
    if (disabled || !items.some((item) => !item.disabled)) return;
    menu.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    position();
    setActive(initialActiveIndex());
  };
  const choose = (index: number) => {
    const item = items[index];
    if (!item || item.disabled) return;
    selectedValue = item.value;
    renderValue();
    close(true);
    config.onChange?.(selectedValue);
  };
  const setOptions = (nextItems: DropdownItem[]) => {
    const nextSignature = JSON.stringify(nextItems);
    if (nextSignature === signature) return;
    signature = nextSignature;
    const wasOpen = !menu.hidden;
    const oldActiveValue = items[activeIndex]?.value;
    items = [...nextItems];
    if (!items.some((item) => item.value === selectedValue)) {
      selectedValue = items.find((item) => !item.disabled)?.value ?? "";
    }
    menu.replaceChildren(...items.map((item, index) => {
      const option = document.createElement("div");
      option.id = itemId(index);
      option.className = "ui-select-option";
      option.setAttribute("role", "option");
      option.setAttribute("aria-disabled", String(Boolean(item.disabled)));
      const optionLabel = document.createElement("span");
      optionLabel.className = "ui-select-option-label";
      optionLabel.textContent = item.label;
      option.append(optionLabel);
      option.title = item.meta ? `${item.label} (${item.meta})` : item.label;
      if (item.meta) {
        const detail = document.createElement("span"); detail.className = "ui-select-option-meta"; detail.textContent = item.meta; option.append(detail);
      }
      if (item.disabled) option.classList.add("disabled");
      option.addEventListener("mousedown", (event) => event.preventDefault());
      option.addEventListener("click", () => choose(index));
      return option;
    }));
    renderValue();
    if (wasOpen) {
      const mapped = enabledIndex(oldActiveValue);
      position();
      setActive(mapped >= 0 ? mapped : initialActiveIndex());
    }
  };
  setOptions(items);
  trigger.addEventListener("click", () => menu.hidden ? open() : close());
  trigger.addEventListener("keydown", (event) => {
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      const fromPlaceholder = menu.hidden && enabledIndex(selectedValue) < 0;
      if (menu.hidden) open();
      if (menu.hidden) return;
      const key = fromPlaceholder && event.key === "ArrowUp" ? "End"
        : fromPlaceholder && event.key === "ArrowDown" ? "Home" : event.key;
      setActive(nextDropdownIndex(activeIndex, key, items));
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (menu.hidden) open(); else choose(activeIndex);
    } else if (event.key === "Escape" && !menu.hidden) { event.preventDefault(); close(true); }
    else if (event.key === "Tab" && !menu.hidden) close();
  });
  document.addEventListener("mousedown", (event) => {
    if (!menu.hidden && !container.contains(event.target as Node) && !menu.contains(event.target as Node)) close();
  });
  document.addEventListener("keydown", (event) => { if (event.key === "Escape" && !menu.hidden) close(true); });
  window.addEventListener("resize", () => { if (!menu.hidden) position(); });
  window.addEventListener("scroll", (event) => { if (!menu.hidden && event.target !== menu) position(); }, true);
  return {
    setOptions,
    getValue: () => selectedValue,
    setValue: (next: string) => {
      if (next === selectedValue || !items.some((item) => item.value === next)) return;
      selectedValue = next;
      renderValue();
      if (!menu.hidden) setActive(initialActiveIndex());
    },
    setDisabled: (flag: boolean) => { disabled = flag; trigger.disabled = flag; if (flag) close(); },
    isOpen: () => !menu.hidden,
    close: () => close(),
  };
}
