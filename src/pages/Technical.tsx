import { ArrowRight, CalendarCheck } from "lucide-react";
import { PageHead } from "../components/Common";
import PhotoPdfResource from "../features/photo-pdf/PhotoPdf";

export default function Technical({
  onOpenVisits,
}: {
  onOpenVisits: () => void;
}) {
  return (
    <section>
      <PageHead
        eyebrow="РАБОЧЕЕ ПРОСТРАНСТВО"
        title="Техотдел"
        description="Инструменты для выездов и фотоотчётов."
      />
      <PhotoPdfResource />
      <div className="service-grid technical-visit-link">
        <button
          type="button"
          className="service-card service-lime"
          onClick={onOpenVisits}
        >
          <div className="service-top">
            <span className="service-icon">
              <CalendarCheck size={24} aria-hidden="true" />
            </span>
            <ArrowRight
              className="service-arrow"
              size={20}
              aria-hidden="true"
            />
          </div>
          <h3>Контроль объездов</h3>
          <p>План, выполнение выездов и сохранённые отчёты.</p>
        </button>
      </div>
    </section>
  );
}
