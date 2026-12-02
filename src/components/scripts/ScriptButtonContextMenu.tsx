export type ScriptButtonContextMenuState = {
  buttonId: string;
  x: number;
  y: number;
  /** How the buttons around it are laid out: a row (top / bottom bar) moves left / right. */
  axis: ScriptButtonAxis;
};

export type ScriptButtonAxis = "horizontal" | "vertical";

type ScriptButtonContextMenuProps = {
  menu: ScriptButtonContextMenuState;
  onModify(): void;
  onMoveUp(): void;
  onMoveDown(): void;
  onRemove(): void;
};

/** Right-click menu of a script button (bar or manager). */
export default function ScriptButtonContextMenu({ menu, onModify, onMoveUp, onMoveDown, onRemove }: ScriptButtonContextMenuProps) {
  return (
    <div
      className="sh-context-menu"
      style={{ top: menu.y, left: menu.x }}
      role="menu"
      aria-label="Command actions"
      onClick={(event) => event.stopPropagation()}
    >
      <button type="button" role="menuitem" onClick={onModify}>
        Modify
      </button>
      <button type="button" role="menuitem" onClick={onMoveUp}>
        {menu.axis === "horizontal" ? "Move Left" : "Move Up"}
      </button>
      <button type="button" role="menuitem" onClick={onMoveDown}>
        {menu.axis === "horizontal" ? "Move Right" : "Move Down"}
      </button>
      <button type="button" role="menuitem" onClick={onRemove}>
        Remove
      </button>
    </div>
  );
}
