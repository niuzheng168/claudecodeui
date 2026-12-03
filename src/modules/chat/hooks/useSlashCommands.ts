import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Dispatch, KeyboardEvent, RefObject, SetStateAction } from 'react';

import { safeLocalStorage } from '@/modules/chat/utils/chatStorage';
import { useProjectSlashCommands } from '@/shared/hooks/useProjectSlashCommands';
import type { LLMProvider, Project, SlashCommand } from '@/shared/types';
import { isCompleteOnlyCommand, isNativeClaudeCommand, isNativeHarnessCommand, isSkillCommand } from '@/shared/utils';

const COMMAND_QUERY_DEBOUNCE_MS = 150;

type CommandMenuTrigger = '/' | '$';

type UseSlashCommandsOptions = {
  selectedProject: Project | null;
  provider: LLMProvider;
  input: string;
  setInput: Dispatch<SetStateAction<string>>;
  textareaRef: RefObject<HTMLTextAreaElement>;
  onExecuteCommand: (command: SlashCommand, rawInput?: string) => void | Promise<void>;
};

const getCommandHistoryKey = (projectName: string) => `command_history_${projectName}`;

const readCommandHistory = (projectName: string): Record<string, number> => {
  const history = safeLocalStorage.getItem(getCommandHistoryKey(projectName));
  if (!history) {
    return {};
  }

  try {
    return JSON.parse(history);
  } catch (error) {
    console.error('Error parsing command history:', error);
    return {};
  }
};

const saveCommandHistory = (projectName: string, history: Record<string, number>) => {
  safeLocalStorage.setItem(getCommandHistoryKey(projectName), JSON.stringify(history));
};

const isPromiseLike = (value: unknown): value is Promise<unknown> =>
  Boolean(value) && typeof (value as Promise<unknown>).then === 'function';

// Provider-native commands are completed into the input on selection and only
// run from an exact Enter, like a typed message.
const isNativeCommand = (command: SlashCommand) =>
  isNativeHarnessCommand(command);

const shouldCompleteOnSelect = (command: SlashCommand) =>
  isSkillCommand(command) || isNativeCommand(command) || isCompleteOnlyCommand(command);

const stripCommandPrefix = (value: string) => value.replace(/^[/$]+/, '');

const filterSlashCommands = (
  commands: SlashCommand[],
  query: string,
  trigger: CommandMenuTrigger = '/',
): SlashCommand[] => {
  const scopedCommands = trigger === '$'
    ? commands.filter(isSkillCommand)
    : commands;
  const normalizedQuery = stripCommandPrefix(query.trim().toLowerCase());
  if (!normalizedQuery) {
    return scopedCommands;
  }

  const namePrefixMatches = scopedCommands.filter((command) =>
    stripCommandPrefix(command.name.toLowerCase()).startsWith(normalizedQuery),
  );

  // Namespaced commands should behave like path completion. Once a provider
  // namespace is typed, only exact command-prefix matches should stay visible.
  if (normalizedQuery.includes(':') || namePrefixMatches.length > 0) {
    return namePrefixMatches;
  }

  const nameSubstringMatches = scopedCommands.filter((command) =>
    stripCommandPrefix(command.name.toLowerCase()).includes(normalizedQuery),
  );
  if (nameSubstringMatches.length > 0) {
    return nameSubstringMatches;
  }

  return scopedCommands.filter((command) =>
    command.description?.toLowerCase().includes(normalizedQuery),
  );
};

export function useSlashCommands({
  selectedProject,
  provider,
  input,
  setInput,
  textareaRef,
  onExecuteCommand,
}: UseSlashCommandsOptions) {
  const { commands: projectCommands } = useProjectSlashCommands(selectedProject, provider);
  const [filteredCommands, setFilteredCommands] = useState<SlashCommand[]>([]);
  const [showCommandMenu, setShowCommandMenu] = useState(false);
  const [commandQuery, setCommandQuery] = useState('');
  const [commandTrigger, setCommandTrigger] = useState<CommandMenuTrigger>('/');
  const [selectedCommandIndex, setSelectedCommandIndex] = useState(-1);
  const [slashPosition, setSlashPosition] = useState(-1);

  const commandQueryTimerRef = useRef<number | null>(null);

  const clearCommandQueryTimer = useCallback(() => {
    if (commandQueryTimerRef.current !== null) {
      window.clearTimeout(commandQueryTimerRef.current);
      commandQueryTimerRef.current = null;
    }
  }, []);

  const resetCommandMenuState = useCallback(() => {
    setShowCommandMenu(false);
    setSlashPosition(-1);
    setCommandQuery('');
    setCommandTrigger('/');
    setSelectedCommandIndex(-1);
    clearCommandQueryTimer();
  }, [clearCommandQueryTimer]);

  // The shared list ordered by this project's usage history, most-used first,
  // so the menu surfaces what the user actually reaches for.
  const slashCommands = useMemo<SlashCommand[]>(() => {
    if (!selectedProject) {
      return [];
    }

    // The user's own skill or command of the same name takes the slot of a
    // Claude Code command rather than being listed twice.
    const userCommandNames = new Set(
      projectCommands
        .filter((command) => command.type === 'skill' || command.type === 'custom')
        .map((command) => command.name),
    );
    const parsedHistory = readCommandHistory(selectedProject.projectId);
    return projectCommands
      .filter((command) => !(isNativeClaudeCommand(command) && userCommandNames.has(command.name)))
      .sort((commandA, commandB) => {
        const commandAUsage = parsedHistory[commandA.name] || 0;
        const commandBUsage = parsedHistory[commandB.name] || 0;
        return commandBUsage - commandAUsage;
      });
  }, [projectCommands, selectedProject]);

  useEffect(() => {
    if (!showCommandMenu) {
      setSelectedCommandIndex(-1);
    }
  }, [showCommandMenu]);

  useEffect(() => {
    setFilteredCommands(filterSlashCommands(slashCommands, commandQuery, commandTrigger));
  }, [commandQuery, commandTrigger, slashCommands]);

  const frequentCommands = useMemo(() => {
    if (!selectedProject || slashCommands.length === 0) {
      return [];
    }

    const parsedHistory = readCommandHistory(selectedProject.projectId);
    const candidates = commandTrigger === '$' ? slashCommands.filter(isSkillCommand) : slashCommands;

    return candidates
      .map((command) => ({
        ...command,
        usageCount: parsedHistory[command.name] || 0,
      }))
      .filter((command) => command.usageCount > 0)
      .sort((commandA, commandB) => commandB.usageCount - commandA.usageCount)
      .slice(0, 5);
  }, [commandTrigger, selectedProject, slashCommands]);

  const trackCommandUsage = useCallback(
    (command: SlashCommand) => {
      if (!selectedProject) {
        return;
      }

      const parsedHistory = readCommandHistory(selectedProject.projectId);
      parsedHistory[command.name] = (parsedHistory[command.name] || 0) + 1;
      saveCommandHistory(selectedProject.projectId, parsedHistory);
    },
    [selectedProject],
  );

  const insertCommandIntoInput = useCallback(
    (command: SlashCommand) => {
      const currentTextarea = textareaRef.current;
      const insertionStart = slashPosition >= 0
        ? slashPosition
        : currentTextarea?.selectionStart ?? input.length;
      const textBeforeCommand = input.slice(0, insertionStart);
      const textAfterCommandStart = input.slice(insertionStart);
      const spaceIndex = textAfterCommandStart.indexOf(' ');
      const textAfterCommand = slashPosition >= 0
        ? (spaceIndex !== -1 ? textAfterCommandStart.slice(spaceIndex).trimStart() : '')
        : input.slice(currentTextarea?.selectionEnd ?? insertionStart);
      const separator = textBeforeCommand && !/\s$/.test(textBeforeCommand) ? ' ' : '';
      const newInput = `${textBeforeCommand}${separator}${command.name}${textAfterCommand ? ` ${textAfterCommand}` : ' '}`;

      setInput(newInput);
      resetCommandMenuState();

      window.requestAnimationFrame(() => {
        currentTextarea?.focus();
        const nextCursorPosition = `${textBeforeCommand}${separator}${command.name} `.length;
        currentTextarea?.setSelectionRange(nextCursorPosition, nextCursorPosition);
      });
    },
    [input, resetCommandMenuState, setInput, slashPosition, textareaRef],
  );

  const executeNonSkillCommand = useCallback(
    (command: SlashCommand) => {
      const executionResult = onExecuteCommand(command);
      if (isPromiseLike(executionResult)) {
        executionResult.then(
          () => {
            resetCommandMenuState();
          },
          () => {
            resetCommandMenuState();
            // Keep behavior silent; execution errors are handled by caller.
          },
        );
      } else {
        resetCommandMenuState();
      }
    },
    [onExecuteCommand, resetCommandMenuState],
  );

  const selectCommandFromKeyboard = useCallback(
    (command: SlashCommand, executeNative = false) => {
      if (isNativeCommand(command) && executeNative && input.trimEnd() === command.name) {
        executeNonSkillCommand(command);
        return;
      }
      if (shouldCompleteOnSelect(command)) {
        insertCommandIntoInput(command);
        return;
      }

      executeNonSkillCommand(command);
    },
    [executeNonSkillCommand, input, insertCommandIntoInput],
  );

  const handleCommandSelect = useCallback(
    (command: SlashCommand | null, index: number, isHover: boolean) => {
      if (!command || !selectedProject) {
        return;
      }

      if (isHover) {
        setSelectedCommandIndex(index);
        return;
      }

      trackCommandUsage(command);
      if (shouldCompleteOnSelect(command)) {
        insertCommandIntoInput(command);
        return;
      }

      executeNonSkillCommand(command);
    },
    [selectedProject, trackCommandUsage, insertCommandIntoInput, executeNonSkillCommand],
  );

  const handleToggleCommandMenu = useCallback(() => {
    const isOpening = !showCommandMenu;
    setShowCommandMenu(isOpening);
    setCommandQuery('');
    setCommandTrigger('/');
    setSelectedCommandIndex(-1);

    if (isOpening) {
      setFilteredCommands(slashCommands);
    }

    textareaRef.current?.focus();
  }, [showCommandMenu, slashCommands, textareaRef]);

  const handleCommandInputChange = useCallback(
    (newValue: string, cursorPos: number) => {
      if (!newValue.trim()) {
        resetCommandMenuState();
        return;
      }

      const textBeforeCursor = newValue.slice(0, cursorPos);
      const backticksBefore = (textBeforeCursor.match(/```/g) || []).length;
      const inCodeBlock = backticksBefore % 2 === 1;

      if (inCodeBlock) {
        resetCommandMenuState();
        return;
      }

      // Match / or $ at start of input OR after whitespace, capturing the token up to cursor.
      const triggerPattern = /(?:^|\s)([/$]\S*)$/;
      const match = textBeforeCursor.match(triggerPattern);

      if (!match) {
        resetCommandMenuState();
        return;
      }

      // Compute actual position of / or $ in the full input string.
      const triggerPos = match.index! + (match[0].length - match[1].length);
      const trigger: CommandMenuTrigger = match[1].startsWith('$') ? '$' : '/';
      const query = match[1].slice(1); // strip leading / or $

      setSlashPosition(triggerPos);
      setCommandTrigger(trigger);
      setShowCommandMenu(true);
      setSelectedCommandIndex(-1);

      clearCommandQueryTimer();
      commandQueryTimerRef.current = window.setTimeout(() => {
        setCommandQuery(query);
      }, COMMAND_QUERY_DEBOUNCE_MS);
    },
    [resetCommandMenuState, clearCommandQueryTimer],
  );

  const handleCommandMenuKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
      if (event.nativeEvent.isComposing || (event.key === 'Tab' &&
          (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey))) return false;
      if (!showCommandMenu) {
        return false;
      }
      if ((event.key === 'Enter' || event.key === 'Tab') && selectedCommandIndex < 0) {
        // An exact native command must not select a different item while the
        // search debounce still holds the previous query. Tab only completes.
        const exact = slashCommands.find((command) =>
          isNativeCommand(command) && command.name === input.trimEnd());
        if (exact) {
          event.preventDefault();
          selectCommandFromKeyboard(exact, event.key === 'Enter');
          return true;
        }
      }

      if (!filteredCommands.length) {
        if (event.key === 'Escape') {
          event.preventDefault();
          resetCommandMenuState();
          return true;
        }
        return false;
      }

      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setSelectedCommandIndex((previousIndex) =>
          previousIndex < filteredCommands.length - 1 ? previousIndex + 1 : 0,
        );
        return true;
      }

      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setSelectedCommandIndex((previousIndex) =>
          previousIndex > 0 ? previousIndex - 1 : filteredCommands.length - 1,
        );
        return true;
      }

      if (event.key === 'Tab' || event.key === 'Enter') {
        event.preventDefault();
        // Until the user arrows through the menu nothing is highlighted, so both
        // keys act on the first match — the entry the menu renders at the top.
        const targetCommand = filteredCommands[selectedCommandIndex >= 0 ? selectedCommandIndex : 0];
        if (!targetCommand) {
          return true;
        }

        // Tab is completion, not submission: it only writes "<name> " into the
        // input and closes the menu, so an argument can still be typed before
        // Enter runs the command. Enter keeps executing the highlighted entry
        // (an exact native command runs; a partial one is completed).
        if (event.key === 'Tab') {
          insertCommandIntoInput(targetCommand);
        } else {
          selectCommandFromKeyboard(targetCommand, true);
        }
        return true;
      }

      if (event.key === 'Escape') {
        event.preventDefault();
        resetCommandMenuState();
        return true;
      }

      return false;
    },
    [
      showCommandMenu,
      filteredCommands,
      input,
      slashCommands,
      insertCommandIntoInput,
      resetCommandMenuState,
      selectCommandFromKeyboard,
      selectedCommandIndex,
    ],
  );

  useEffect(
    () => () => {
      clearCommandQueryTimer();
    },
    [clearCommandQueryTimer],
  );

  return {
    slashCommands,
    slashCommandsCount: slashCommands.length,
    filteredCommands,
    frequentCommands,
    commandQuery,
    showCommandMenu,
    selectedCommandIndex,
    resetCommandMenuState,
    handleCommandSelect,
    handleToggleCommandMenu,
    handleCommandInputChange,
    handleCommandMenuKeyDown,
  };
}
