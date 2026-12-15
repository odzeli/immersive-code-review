# The Immersive Code Review view

**Immersive Code Review** sits in the **Source Control** side bar:

```
PR 123 · shop                     af109a6…c41d2e0
1. Refunds in the order flow      2 files · current
     OrderService.cs              Shop/Orders
     OrdersController.cs          Shop/Api
2. Small fixes                    1 file
All changes                       7 files
```

- Click a file to open the **diff of the whole file**: the merge-base version on the left, your working file on
  the right, so go to definition and search work as usual.
- Links in the agent's answers (`OrderService.cs:169`) also open the diff at that line.
- The view follows the editor: when a changed file's diff becomes active, its row is selected under the current
  step (or the first step that has it), so you see where you are.
- **Open File Without Diff** (the icon on a file) opens the plain file.
- Warnings appear at the top: the clone is not at the PR head, reviewed files have uncommitted changes, the PR moved.
