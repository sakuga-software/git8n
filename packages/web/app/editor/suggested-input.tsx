import { ComboBox } from '@heroui/react/combo-box';
import { Input } from '@heroui/react/input';
import { ListBox } from '@heroui/react/list-box';
import { useState } from 'react';
import type { Suggestion } from './suggestions';

interface Props {
  id: string;
  value: string;
  /** `picked` is true for a value chosen in the list, false for a value typed. */
  onChange: (value: string, picked: boolean) => void;
  /** The values to show. `all` is true when the list opens with its button, before anything is typed. */
  suggest: (all: boolean) => Suggestion[];
  /** Names the list for a screen reader: « Branches du dépôt ». */
  listLabel: string;
  onBlur?: () => void;
  placeholder?: string;
  invalid: boolean;
  className?: string;
}

/**
 * A field that suggests values and keeps any value typed (G8N-122).
 *
 * The list opens as the person types, or with the button at its end. A value
 * outside the list stays valid: GitHub can cut the tree of a large repository.
 * The label of the field is the element `<label for={id}>` of its `Field`.
 */
export function SuggestedInput({
  id,
  value,
  onChange,
  suggest,
  listLabel,
  onBlur,
  placeholder,
  invalid,
  className = 'h-9 font-mono text-[13px]',
}: Props) {
  const [all, setAll] = useState(false);
  const suggestions = suggest(all);

  return (
    <ComboBox
      aria-labelledby={`${id}-label`}
      items={suggestions}
      inputValue={value}
      onInputChange={(typed) => {
        setAll(false);
        onChange(typed, false);
      }}
      onOpenChange={(isOpen, menuTrigger) => setAll(isOpen && menuTrigger === 'manual')}
      selectedKey={null}
      onSelectionChange={(key) => {
        if (key !== null) onChange(String(key), true);
      }}
      // The suggestions come filtered already. The languages filter on the text after the last comma alone.
      defaultFilter={() => true}
      allowsCustomValue
      allowsEmptyCollection
      menuTrigger="input"
      className="w-full"
    >
      <ComboBox.InputGroup className="w-full">
        <Input
          id={id}
          placeholder={placeholder}
          onBlur={onBlur}
          spellCheck={false}
          autoCapitalize="none"
          autoComplete="off"
          aria-invalid={invalid}
          aria-describedby={`${id}-problem`}
          className={`${className} w-full pr-8`}
        />
        {/* The button stays in the tree: a child that comes and goes would mount the field again and lose the focus. */}
        <ComboBox.Trigger
          aria-label={`Ouvrir : ${listLabel}`}
          className={suggest(true).length === 0 ? 'hidden' : undefined}
        />
      </ComboBox.InputGroup>
      <ComboBox.Popover placement="bottom start">
        <ListBox aria-label={listLabel} className="max-h-72 overflow-y-auto">
          {suggestions.map((suggestion) => (
            <ListBox.Item key={suggestion.value} id={suggestion.value} textValue={suggestion.value}>
              <span className="flex min-w-0 flex-1 items-baseline justify-between gap-3">
                <span className="truncate font-mono text-xs [overflow-wrap:anywhere]">{suggestion.value}</span>
                {suggestion.hint && <span className="text-muted text-[11px] whitespace-nowrap">{suggestion.hint}</span>}
              </span>
            </ListBox.Item>
          ))}
        </ListBox>
      </ComboBox.Popover>
    </ComboBox>
  );
}
