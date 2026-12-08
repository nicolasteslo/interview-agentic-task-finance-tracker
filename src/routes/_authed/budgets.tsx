import { createFileRoute, Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, useEffect } from "react";
import { m } from "#/paraglide/messages";
import { formatMinor, minorToInputValue, parseAmountToMinor } from "#/lib/money";
import { EditButton, DeleteButton } from "#/components/ui/action-buttons";
import { Badge } from "#/components/ui/badge";
import { Button } from "#/components/ui/button";
import { CategoryBadge } from "#/components/ui/category-badge";
import { Input } from "#/components/ui/input";
import { Label } from "#/components/ui/label";
import { Select, SelectItem } from "#/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "#/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "#/components/ui/alert-dialog";
import {
  getBudgets,
  createBudget,
  updateBudget,
  deleteBudget,
} from "#/server/budgets.functions";
import { getCategories } from "#/server/categories.functions";

const BUDGETS_QUERY_KEY = ["budgets"] as const;
// Shared with the categories page so both stay in sync.
const CATEGORIES_QUERY_KEY = ["categories"] as const;

type BudgetsData = Awaited<ReturnType<typeof getBudgets>>;
type BudgetRow = BudgetsData["budgets"][number];
type CategoryRow = Awaited<ReturnType<typeof getCategories>>[number];

/** Picker options as "Parent / Child" paths, sorted so children follow
 * their parent. */
function orderedCategoryOptions(categories: CategoryRow[]) {
  const byId = new Map(categories.map((c) => [c.id, c]));
  const path = (c: CategoryRow): string => {
    const names = [c.name];
    const seen = new Set([c.id]);
    let parent = c.parent_id ? byId.get(c.parent_id) : undefined;
    while (parent && !seen.has(parent.id)) {
      names.unshift(parent.name);
      seen.add(parent.id);
      parent = parent.parent_id ? byId.get(parent.parent_id) : undefined;
    }
    return names.join(" / ");
  };
  return categories
    .map((c) => ({ id: c.id, label: path(c) }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

// --- Add/Edit form ---

function BudgetForm({
  isOpen,
  editing,
  categoryOptions,
  onClose,
  onSubmit,
  error,
}: {
  isOpen: boolean;
  editing: BudgetRow | null;
  categoryOptions: { id: string; label: string }[];
  onClose: () => void;
  onSubmit: (data: { categoryId: string; limitMinor: number }) => Promise<void>;
  error: string | null;
}) {
  const [categoryId, setCategoryId] = useState("");
  const [limit, setLimit] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setCategoryId(editing?.categoryId ?? "");
    setLimit(editing ? String(minorToInputValue(editing.limitMinor)) : "");
    setValidationError(null);
    setSubmitting(false);
  }, [isOpen, editing]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editing && !categoryId) {
      setValidationError(m.budget_category_required());
      return;
    }
    const limitMinor = parseAmountToMinor(limit);
    if (limitMinor === null || limitMinor <= 0) {
      setValidationError(m.budget_limit_invalid());
      return;
    }
    setValidationError(null);
    setSubmitting(true);
    try {
      await onSubmit({ categoryId, limitMinor });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={isOpen} onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{editing ? m.edit_budget() : m.add_budget()}</DialogTitle>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-4" noValidate>
          <div>
            <Label htmlFor="budget-category" className="mb-1">
              {m.budget_category_label()}
            </Label>
            {editing ? (
              <p id="budget-category" className="text-sm font-medium">
                {editing.categoryName}
              </p>
            ) : categoryOptions.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {m.budget_no_categories_left()}
              </p>
            ) : (
              <Select
                id="budget-category"
                value={categoryId}
                onChange={(e) => setCategoryId(e.target.value)}
              >
                <SelectItem value="">{m.budget_category_placeholder()}</SelectItem>
                {categoryOptions.map((c) => (
                  <SelectItem key={c.id} value={c.id}>
                    {c.label}
                  </SelectItem>
                ))}
              </Select>
            )}
          </div>
          <div>
            <Label htmlFor="budget-limit" className="mb-1">
              {m.budget_limit_label()}
            </Label>
            <Input
              id="budget-limit"
              type="text"
              inputMode="decimal"
              value={limit}
              onChange={(e) => setLimit(e.target.value)}
              placeholder="500.00"
              className="w-40"
              autoFocus={!!editing}
            />
          </div>
          {(validationError || error) && (
            <div className="text-destructive text-sm" role="alert">
              {validationError ?? error}
            </div>
          )}
          <DialogFooter className="pt-2">
            <Button type="button" variant="outline" onClick={onClose} disabled={submitting}>
              {m.cancel()}
            </Button>
            <Button type="submit" disabled={submitting}>
              {submitting ? m.saving() : editing ? m.save_changes() : m.add_budget()}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// --- Row ---

/** Amount cell: a column on desktop, "Label value" inline on phones where
 * the header row is hidden. */
function Amount({
  label,
  testId,
  width,
  className = "",
  children,
}: {
  label: string;
  testId: string;
  width: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <span className={`flex items-baseline gap-1 shrink-0 text-sm sm:block sm:text-right ${width}`}>
      <span className="sm:hidden text-xs text-muted-foreground">{label}</span>
      <span className={`font-mono whitespace-nowrap ${className}`} data-testid={testId}>
        {children}
      </span>
    </span>
  );
}

function BudgetRowView({
  budget,
  onEdit,
  onDelete,
}: {
  budget: BudgetRow;
  onEdit: (b: BudgetRow) => void;
  onDelete: (b: BudgetRow) => void;
}) {
  const percent = Math.round((budget.spentMinor / budget.limitMinor) * 100);
  return (
    <div
      className="flex flex-wrap items-center gap-3 px-3 py-3 hover:bg-accent/50 transition-colors"
      data-testid="budget-row"
      aria-label={budget.categoryName}
      role="group"
    >
      <div className="w-full sm:w-auto sm:flex-1 sm:min-w-48">
        <div className="flex items-center gap-2">
          <CategoryBadge name={budget.categoryName} color={budget.categoryColor} />
          {budget.hasSubcategories && (
            <span className="text-xs text-muted-foreground">
              {m.budget_includes_subcategories()}
            </span>
          )}
          {budget.isOver && <Badge variant="destructive">{m.budget_over_badge()}</Badge>}
        </div>
        <div
          className="mt-2 h-2 w-full rounded-full bg-muted overflow-hidden"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.min(percent, 100)}
          aria-label={m.budget_progress_label({ category: budget.categoryName, percent })}
        >
          <div
            className={`h-full ${budget.isOver ? "bg-destructive" : percent >= 80 ? "bg-amber-500" : "bg-primary"}`}
            style={{ width: `${Math.min(percent, 100)}%` }}
          />
        </div>
      </div>
      <Amount label={m.budget_column_limit()} testId="budget-limit" width="sm:w-24">
        {formatMinor(budget.limitMinor)}
      </Amount>
      <Amount label={m.budget_column_spent()} testId="budget-spent" width="sm:w-24">
        {formatMinor(budget.spentMinor)}
      </Amount>
      <Amount
        label={m.budget_column_left()}
        testId="budget-left"
        width="sm:w-36"
        className={budget.isOver ? "text-destructive font-semibold" : ""}
      >
        {budget.isOver
          ? m.budget_over_by({ amount: formatMinor(-budget.remainingMinor) })
          : formatMinor(budget.remainingMinor)}
      </Amount>
      <span className="ml-auto sm:ml-0 sm:w-36 shrink-0 flex justify-end gap-1">
        <EditButton onClick={() => onEdit(budget)} data-testid="edit-budget" />
        <DeleteButton onClick={() => onDelete(budget)} data-testid="delete-budget" />
      </span>
    </div>
  );
}

// --- Page ---

export const Route = createFileRoute("/_authed/budgets")({
  component: BudgetsPage,
});

function BudgetsPage() {
  const queryClient = useQueryClient();
  const getBudgetsFn = useServerFn(getBudgets);
  const getCategoriesFn = useServerFn(getCategories);
  const createBudgetFn = useServerFn(createBudget);
  const updateBudgetFn = useServerFn(updateBudget);
  const deleteBudgetFn = useServerFn(deleteBudget);

  const { data, isLoading } = useQuery({
    queryKey: BUDGETS_QUERY_KEY,
    queryFn: () => getBudgetsFn(),
  });
  const { data: categories = [] } = useQuery({
    queryKey: CATEGORIES_QUERY_KEY,
    queryFn: () => getCategoriesFn(),
  });
  const budgets = data?.budgets ?? [];
  const maxBudgets = data?.maxBudgets ?? null;
  const atLimit = maxBudgets !== null && budgets.length >= maxBudgets;

  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: BUDGETS_QUERY_KEY });
  const createMutation = useMutation({
    mutationFn: (d: { categoryId: string; limitMinor: number }) => createBudgetFn({ data: d }),
    onSuccess: invalidate,
  });
  const updateMutation = useMutation({
    mutationFn: (d: { id: string; limitMinor: number }) => updateBudgetFn({ data: d }),
    onSuccess: invalidate,
  });
  const deleteMutation = useMutation({
    mutationFn: (d: { id: string }) => deleteBudgetFn({ data: d }),
    onSuccess: invalidate,
  });

  const [isFormOpen, setIsFormOpen] = useState(false);
  const [editing, setEditing] = useState<BudgetRow | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<BudgetRow | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const budgetedIds = new Set(budgets.map((b) => b.categoryId));
  const categoryOptions = orderedCategoryOptions(categories).filter(
    (c) => !budgetedIds.has(c.id),
  );

  const openForm = (budget: BudgetRow | null) => {
    setEditing(budget);
    setFormError(null);
    setIsFormOpen(true);
  };
  const closeForm = () => {
    setIsFormOpen(false);
    setEditing(null);
    setFormError(null);
  };

  const handleSubmit = async (d: { categoryId: string; limitMinor: number }) => {
    setFormError(null);
    const result = editing
      ? await updateMutation.mutateAsync({ id: editing.id, limitMinor: d.limitMinor })
      : await createMutation.mutateAsync(d);
    if ("error" in result) {
      setFormError(
        result.code === "budget_limit_reached" && "limit" in result
          ? m.budget_limit_reached({ limit: result.limit })
          : result.code === "budget_exists"
            ? m.budget_exists()
            : (result.error ?? null),
      );
      return;
    }
    closeForm();
  };

  const handleDeleteConfirm = async () => {
    if (!deleting) return;
    setDeleteError(null);
    const result = await deleteMutation.mutateAsync({ id: deleting.id });
    if ("error" in result) {
      setDeleteError(result.error ?? null);
      return;
    }
    setDeleting(null);
  };

  const monthLabel = new Date().toLocaleDateString("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });

  return (
    <div className="min-h-screen">
      <header className="border-b border-line/50 bg-header-bg/80 backdrop-blur-sm">
        <div className="page-wrap py-4 flex items-center justify-between gap-4">
          <div>
            <h1 className="text-xl font-bold display-title">{m.budgets_title()}</h1>
            <p className="text-sm text-muted-foreground mt-0.5">{m.budgets_subtitle()}</p>
          </div>
          <Button onClick={() => openForm(null)} disabled={atLimit}>
            {m.add_budget()}
          </Button>
        </div>
      </header>

      <main className="page-wrap py-8 space-y-4">
        {maxBudgets !== null && (
          <div className="flex flex-wrap items-center gap-2 text-sm" data-testid="budget-usage">
            <span className="text-muted-foreground">
              {m.budgets_usage({ used: budgets.length, limit: maxBudgets })}
            </span>
            {atLimit && (
              <Link to="/billing" className="font-medium text-primary underline">
                {m.budgets_upgrade_link()}
              </Link>
            )}
          </div>
        )}

        {isLoading ? (
          <div className="flex items-center justify-center py-16">
            <span className="text-sm text-muted-foreground">{m.loading_budgets()}</span>
          </div>
        ) : budgets.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-16 text-center">
            <h3 className="text-base font-medium mb-1">{m.no_budgets_yet()}</h3>
            <p className="text-sm text-muted-foreground mb-4 max-w-sm">
              {m.add_first_budget()}
            </p>
          </div>
        ) : (
          <div className="island-shell rounded-xl overflow-hidden">
            <div className="px-3 pt-3 text-xs text-muted-foreground">
              {m.budgets_month({ month: monthLabel })}
            </div>
            <div className="flex items-center gap-3 px-3 py-2 bg-muted/40 border-b border-line/50 text-xs font-semibold text-muted-foreground uppercase tracking-wider">
              <span className="flex-1 min-w-48">{m.budget_column_category()}</span>
              <span className="hidden sm:block w-24 shrink-0 text-right">{m.budget_column_limit()}</span>
              <span className="hidden sm:block w-24 shrink-0 text-right">{m.budget_column_spent()}</span>
              <span className="hidden sm:block w-36 shrink-0 text-right">{m.budget_column_left()}</span>
              <span className="hidden sm:block w-36 shrink-0 text-right">{m.actions_column()}</span>
            </div>
            <div className="divide-y divide-line/30">
              {budgets.map((b) => (
                <BudgetRowView
                  key={b.id}
                  budget={b}
                  onEdit={openForm}
                  onDelete={(row) => {
                    setDeleteError(null);
                    setDeleting(row);
                  }}
                />
              ))}
            </div>
          </div>
        )}
      </main>

      <BudgetForm
        isOpen={isFormOpen}
        editing={editing}
        categoryOptions={categoryOptions}
        onClose={closeForm}
        onSubmit={handleSubmit}
        error={formError}
      />

      <AlertDialog open={!!deleting} onOpenChange={(open) => !open && setDeleting(null)}>
        <AlertDialogContent className="sm:max-w-sm">
          <AlertDialogHeader>
            <AlertDialogTitle>{m.delete_budget_title()}</AlertDialogTitle>
            <AlertDialogDescription>
              {m.delete_budget_confirm({ category: deleting?.categoryName ?? "" })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {deleteError && (
            <div className="text-destructive text-sm" role="alert">
              {deleteError}
            </div>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel>{m.cancel()}</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={handleDeleteConfirm}>
              {m.delete()}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
