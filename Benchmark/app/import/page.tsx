import { ImportForm } from "./import-form";

export const dynamic = "force-dynamic";

export default function ImportPage() {
  return (
    <>
      <h1>Import a task</h1>
      <p className="muted">
        Bring in a task folder, a CSV rubric, a JSON rubric, or a rubric-evidence file. A rubric-evidence file has the statements and a rubric version only, so the task text and the input files are added here.
        Notes are saved with the rubric and are never sent to a model. An input&apos;s role is saved and is never shown to a model. Acceptance criteria are left out. A title that is only dashes becomes the folder name.
        A statement that needs inputs but names none is filled in from its wording; correct that list before saving. Saving writes a new pack version and leaves the earlier one in place, so large input files are not copied.
      </p>
      <ImportForm />
    </>
  );
}
