import React, { useState, useEffect, useRef, useCallback } from 'react';

export default function IMEInput({
  value = '',
  onChange = undefined,
  onBlur = undefined,
  onFocus = undefined,
  onKeyDown = undefined,
  placeholder = undefined,
  className = 'form-input',
  style = undefined,
  type = 'text',
  multiline = false,
  rows = 3,
  ...props
}) {
  const [localValue, setLocalValue] = useState(value ?? '');
  const isFocusedRef = useRef(false);
  const isComposingRef = useRef(false);
  const dirtySinceFocusRef = useRef(false);
  const debounceTimerRef = useRef(null);

  // Sync external value ONLY when user is not actively focused/editing
  useEffect(() => {
    if (!isFocusedRef.current) {
      setLocalValue(value ?? '');
    }
  }, [value]);

  const flushParentChange = useCallback((val, originalTarget) => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (onChange) {
      const syntheticEvt = {
        target: {
          name: originalTarget?.name,
          value: val,
        }
      };
      onChange(syntheticEvt);
    }
  }, [onChange]);

  const handleChange = (e) => {
    const newVal = e.target.value;
    setLocalValue(newVal);
    dirtySinceFocusRef.current = true;

    if (isComposingRef.current) {
      return;
    }

    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
    }

    const targetInfo = { name: e.target.name };
    debounceTimerRef.current = setTimeout(() => {
      flushParentChange(newVal, targetInfo);
    }, 250);
  };

  const handleCompositionStart = () => {
    isComposingRef.current = true;
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  };

  const handleCompositionEnd = (e) => {
    isComposingRef.current = false;
    const newVal = e.target.value;
    setLocalValue(newVal);
    dirtySinceFocusRef.current = true;
    const targetInfo = { name: e.target.name };
    debounceTimerRef.current = setTimeout(() => {
      flushParentChange(newVal, targetInfo);
    }, 250);
  };

  const handleKeyDown = (e) => {
    if (!multiline && e.key === 'Enter' && !isComposingRef.current && dirtySinceFocusRef.current) {
      flushParentChange(localValue, { name: e.target.name });
      dirtySinceFocusRef.current = false;
    }
    if (onKeyDown) onKeyDown(e);
  };

  const handleFocus = (e) => {
    isFocusedRef.current = true;
    dirtySinceFocusRef.current = false;
    if (onFocus) onFocus(e);
  };

  const handleBlur = (e) => {
    isFocusedRef.current = false;
    isComposingRef.current = false;
    // Only flush to parent if value actually changed while focused (prevents phantom dirty state)
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (dirtySinceFocusRef.current && onChange) {
      onChange(e);
    }
    dirtySinceFocusRef.current = false;
    if (onBlur) {
      onBlur(e);
    }
  };

  useEffect(() => {
    return () => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
      }
    };
  }, []);

  if (multiline) {
    return (
      <textarea
        {...props}
        rows={rows}
        className={className}
        style={style}
        value={localValue}
        placeholder={placeholder}
        onChange={handleChange}
        onCompositionStart={handleCompositionStart}
        onCompositionEnd={handleCompositionEnd}
        onFocus={handleFocus}
        onBlur={handleBlur}
        onKeyDown={handleKeyDown}
      />
    );
  }

  return (
    <input
      {...props}
      type={type}
      className={className}
      style={style}
      value={localValue}
      placeholder={placeholder}
      onChange={handleChange}
      onCompositionStart={handleCompositionStart}
      onCompositionEnd={handleCompositionEnd}
      onFocus={handleFocus}
      onBlur={handleBlur}
      onKeyDown={handleKeyDown}
    />
  );
}
