import { useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent } from "react";

interface Props {
  label: string;
  placeholder: string;
  value: string;
  options: { value: string; label: string }[];
  disabled: boolean;
  onChange: (value: string) => void;
}

export function BindingPicker({ label, placeholder, value, options, disabled, onChange }: Props) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const [activeValue, setActiveValue] = useState<string | null>(null);
  const choices = [{ value: "", label: placeholder }, ...options];
  const selectedIndex = Math.max(0, choices.findIndex((choice) => choice.value === value));
  const focusedIndex = choices.findIndex((choice) => choice.value === activeValue);
  const activeIndex = focusedIndex < 0 ? selectedIndex : focusedIndex;
  const expanded = activeValue !== null && !disabled;
  const listID = `${id}-options`;

  useEffect(() => {
    if (disabled) setActiveValue(null);
  }, [disabled]);

  useEffect(() => {
    if (!expanded) return;
    const dismiss = (event: MouseEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) {
        setActiveValue(null);
      }
    };
    document.addEventListener("click", dismiss);
    return () => document.removeEventListener("click", dismiss);
  }, [expanded]);

  useEffect(() => {
    const menu = list.current;
    const option = menu?.children.item(activeIndex);
    if (!expanded || !menu || !option) return;
    const bounds = menu.getBoundingClientRect();
    const row = option.getBoundingClientRect();
    if (row.top < bounds.top) menu.scrollTop -= bounds.top - row.top;
    else if (row.bottom > bounds.bottom) menu.scrollTop += row.bottom - bounds.bottom;
  }, [activeIndex, expanded]);

  function choose(next: string) {
    setActiveValue(null);
    if (next !== value) onChange(next);
  }

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      const index = expanded
        ? Math.min(choices.length - 1, Math.max(0, activeIndex + step))
        : selectedIndex;
      setActiveValue(choices[index].value);
    } else if (expanded && (event.key === "Home" || event.key === "End")) {
      event.preventDefault();
      setActiveValue(choices[event.key === "Home" ? 0 : choices.length - 1].value);
    } else if (expanded && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      choose(choices[activeIndex].value);
    } else if (expanded && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setActiveValue(null);
    } else if (event.key === "Tab") {
      setActiveValue(null);
    }
  }

  return (
    <div className="storage-binding-picker" ref={root}>
      <span id={`${id}-label`}>{label}</span>
      <div>
        <button
          className="storage-binding-picker-trigger"
          type="button"
          role="combobox"
          aria-labelledby={`${id}-label`}
          aria-expanded={expanded}
          aria-controls={expanded ? listID : undefined}
          aria-activedescendant={expanded ? `${listID}-${activeIndex}` : undefined}
          disabled={disabled}
          onClick={() => setActiveValue(expanded ? null : choices[selectedIndex].value)}
          onKeyDown={onKeyDown}
        >
          <span>{choices[selectedIndex].label}</span>
        </button>
        {expanded && (
          <ul
            className="storage-binding-picker-options"
            id={listID}
            role="listbox"
            aria-labelledby={`${id}-label`}
            ref={list}
          >
            {choices.map((choice, index) => (
              <li
                key={choice.value}
                id={`${listID}-${index}`}
                role="option"
                aria-selected={index === selectedIndex}
                data-active={index === activeIndex}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => choose(choice.value)}
              >
                {choice.label}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
