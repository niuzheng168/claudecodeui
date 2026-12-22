import { useCallback, useMemo, useState } from "react";
import { Check, ChevronDown, Folder, FolderGit2, Server } from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  Card,
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  Dialog,
  DialogContent,
  DialogTitle,
  Pill,
  PillBar,
} from "@/shared/ui";
import {
  useChooseWorkbenchDirectory,
  useWorkbenchDirectories,
  type WorkbenchDirectory,
} from "@/shared/codeyWorkbench";
import { tokenSearchFilter } from "@/modules/chat/utils/commandSearch";

type Entry = { directory: WorkbenchDirectory; index: number };
type Mode = "task" | "folder";

function DirectoryIcon({ directory, className }: { directory: WorkbenchDirectory; className: string }) {
  if (directory.task) return <Server className={className} />;
  return directory.worktree ? <FolderGit2 className={className} /> : <Folder className={className} />;
}

function SelectedSummary({ directory, canPick }: { directory: WorkbenchDirectory; canPick: boolean }) {
  return (
    <>
      <DirectoryIcon directory={directory} className="h-5 w-5 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        {directory.task ? (
          <>
            <div className="truncate text-xs font-semibold text-foreground">
              {directory.machine}
            </div>
            <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
              {directory.name}
            </p>
          </>
        ) : (
          <>
            <div className="flex items-center gap-1">
              <span className="shrink-0 text-xs font-semibold text-foreground">
                {directory.machine}
              </span>
              <span className="text-xs text-muted-foreground">·</span>
              <span className="truncate text-xs text-foreground">
                {directory.worktree || directory.name}
              </span>
            </div>
            <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
              {directory.path}
            </p>
          </>
        )}
      </div>
      {canPick && (
        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform group-hover:translate-y-0.5" />
      )}
    </>
  );
}

/**
 * Where the new session starts, when the Codey Workbench embeds this page and
 * offers more than one choice: a card under the model card, in its design.
 * When a project offers both new tasks and existing folders, the card first
 * lets the user choose whether the session is a new task (then pick only a
 * machine, with no folder paths shown) or an existing folder (then pick a
 * directory). Picking another choice hands it back to the Workbench.
 */
export default function WorkbenchDirectoryPicker() {
  const { t } = useTranslation("chat");
  const offer = useWorkbenchDirectories();
  const chooseDirectory = useChooseWorkbenchDirectory();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [dialogMode, setDialogMode] = useState<Mode>("task");
  const [search, setSearch] = useState("");

  /** New tasks (one per task-capable machine) and existing folders grouped by machine, in the Workbench's order. */
  const { tasks, folders, machines } = useMemo(() => {
    const foundTasks: Entry[] = [];
    const foundFolders: Entry[] = [];
    const groups = new Map<string, Entry[]>();
    offer?.directories.forEach((directory, index) => {
      if (directory.task) {
        foundTasks.push({ directory, index });
      } else {
        foundFolders.push({ directory, index });
        groups.set(directory.machine, [...(groups.get(directory.machine) ?? []), { directory, index }]);
      }
    });
    return { tasks: foundTasks, folders: foundFolders, machines: [...groups] };
  }, [offer]);

  const setPickerOpen = useCallback((open: boolean) => {
    setDialogOpen(open);
    if (!open) {
      setSearch("");
    }
  }, []);

  const selected = offer?.directories[offer.selected];
  if (!offer || !selected || offer.directories.length < 2) {
    return null;
  }

  const hasBoth = tasks.length > 0 && folders.length > 0;
  const currentMode: Mode = selected.task ? "task" : "folder";
  const canPick = selected.task ? tasks.length > 1 : folders.length > 1;
  const shown: Mode = !tasks.length ? "folder" : !folders.length ? "task" : dialogMode;
  // A new task is one entry per machine: no machine headings over them.
  const groups: [string, Entry[]][] = shown === "task" ? [["", tasks]] : machines;

  const openDialog = (nextMode: Mode) => {
    setDialogMode(nextMode);
    setSearch("");
    setDialogOpen(true);
  };

  const choose = (index: number) => {
    setPickerOpen(false);
    if (index !== offer.selected) {
      chooseDirectory(index);
    }
  };

  const selectTaskMode = () => {
    if (selected.task) return;
    if (tasks.length === 1 && tasks[0].directory.available) {
      choose(tasks[0].index);
      return;
    }
    openDialog("task");
  };

  const selectFolderMode = () => {
    if (!selected.task) return;
    if (folders.length === 1 && folders[0].directory.available) {
      choose(folders[0].index);
      return;
    }
    openDialog("folder");
  };

  const summaryTitle = selected.task
    ? `${selected.machine} · ${selected.name}`
    : `${selected.machine} · ${selected.path}`;

  return (
    <Dialog open={dialogOpen} onOpenChange={setPickerOpen}>
      {hasBoth ? (
        <Card className="mx-auto mt-2 max-w-xs overflow-hidden border-border/60">
          <div className="p-1.5">
            <PillBar className="flex w-full">
              <Pill
                isActive={Boolean(selected.task)}
                aria-pressed={Boolean(selected.task)}
                onClick={selectTaskMode}
                className="flex-1 justify-center py-1.5 text-xs"
              >
                {t("workbenchDirectory.newTask", { defaultValue: "New task" })}
              </Pill>
              <Pill
                isActive={!selected.task}
                aria-pressed={!selected.task}
                onClick={selectFolderMode}
                className="flex-1 justify-center py-1.5 text-xs"
              >
                {t("workbenchDirectory.existingFolder", { defaultValue: "Existing folder" })}
              </Pill>
            </PillBar>
          </div>
          {canPick ? (
            <button
              type="button"
              onClick={() => openDialog(currentMode)}
              title={summaryTitle}
              className="group flex w-full items-center gap-2 border-t border-border/60 p-3 text-left transition-colors hover:bg-muted/40"
            >
              <SelectedSummary directory={selected} canPick />
            </button>
          ) : (
            <div
              title={summaryTitle}
              className="flex items-center gap-2 border-t border-border/60 p-3"
            >
              <SelectedSummary directory={selected} canPick={false} />
            </div>
          )}
        </Card>
      ) : (
        <Card className="mx-auto mt-2 max-w-xs overflow-hidden border-border/60 transition-all duration-150 hover:border-border hover:shadow-md active:scale-[0.99]">
          <button
            type="button"
            onClick={() => openDialog(currentMode)}
            title={summaryTitle}
            className="group flex w-full items-center gap-2 p-3 text-left"
          >
            <SelectedSummary directory={selected} canPick />
          </button>
        </Card>
      )}

      <DialogContent className="max-w-md overflow-hidden p-0">
        <DialogTitle>Directory Selector</DialogTitle>
        <div className="border-b border-border/60 bg-muted/20 px-4 py-3">
          <p className="text-sm font-semibold text-foreground">
            {shown === "task"
              ? t("workbenchDirectory.chooseMachine", { defaultValue: "Choose a machine" })
              : t("workbenchDirectory.choose", { defaultValue: "Choose a directory" })}
          </p>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            {shown === "task"
              ? t("workbenchDirectory.machineDescription", {
                defaultValue: "The new session gets a task folder of its own on that machine",
              })
              : t("workbenchDirectory.description", {
                defaultValue: "The machine and folder the new session starts in",
              })}
          </p>
        </div>
        <Command key={shown} filter={tokenSearchFilter}>
          <CommandInput
            value={search}
            onValueChange={setSearch}
            placeholder={shown === "task"
              ? t("workbenchDirectory.searchMachines", { defaultValue: "Search machines..." })
              : t("workbenchDirectory.search", { defaultValue: "Search machines and folders..." })}
          />
          <CommandList className="max-h-[350px]">
            <CommandEmpty>
              {shown === "task"
                ? t("workbenchDirectory.noMachines", { defaultValue: "No machines found." })
                : t("workbenchDirectory.noneFound", { defaultValue: "No folders found." })}
            </CommandEmpty>
            {groups.map(([machine, entries], groupIndex) => (
              <CommandGroup
                key={machine}
                heading={machine || undefined}
                className={groupIndex > 0 ? "border-t border-border/40" : undefined}
              >
                {entries.map(({ directory, index }) => (
                  <CommandItem
                    key={index}
                    value={shown === "task"
                      ? directory.machine
                      : `${directory.machine} ${directory.name} ${directory.worktree} ${directory.path}`}
                    disabled={!directory.available}
                    onSelect={() => choose(index)}
                  >
                    <DirectoryIcon directory={directory} className="h-4 w-4 shrink-0 text-muted-foreground" />
                    {shown === "task" ? (
                      <div className="min-w-0 flex-1 truncate">{directory.machine}</div>
                    ) : (
                      <div className="min-w-0 flex-1">
                        <div className="truncate">{directory.worktree || directory.name}</div>
                        <div className="truncate font-mono text-[10px] text-muted-foreground">
                          {directory.path}
                        </div>
                      </div>
                    )}
                    {!directory.available && (
                      <span className="shrink-0 text-[11px] text-muted-foreground">
                        {t("workbenchDirectory.unavailable", { defaultValue: "Unavailable" })}
                      </span>
                    )}
                    {index === offer.selected && <Check className="ml-auto h-4 w-4 shrink-0 text-primary" />}
                  </CommandItem>
                ))}
              </CommandGroup>
            ))}
          </CommandList>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
