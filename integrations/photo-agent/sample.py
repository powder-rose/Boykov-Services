"""Generate a test MIME message from the three local catalog illustrations."""
import io
from email.message import EmailMessage
from email import policy
from pathlib import Path
from PIL import Image
from photos import sha

EXAMPLES = [
    ("thermal", "Специалист обследует электрощит тепловизором"),
    ("insulation", "Измерение сопротивления изоляции в распределительном щите"),
    ("breakers", "Испытание автоматического выключателя на стенде"),
]


def create_sample(root: Path):
    mail = EmailMessage(policy=policy.SMTP)
    mail["Subject"] = "Демонстрационный фотоотчёт"
    mail["From"] = "test@example.invalid"
    mail["To"] = "lab@example.invalid"
    mail["Message-ID"] = "<sample-v1@example.invalid>"
    mail.set_content("Учебное письмо без данных заказчика.")
    mail.add_alternative('<html><img src="cid:test-picture"><img src="cid:signature"></html>', subtype="html")
    html = mail.get_payload()[1]
    labels = {}
    shots = []
    for group, alt in EXAMPLES:
        with Image.open(next((root / group).glob("*.webp"))) as original:
            buf = io.BytesIO()
            original.convert("RGB").save(buf, "JPEG", quality=97)
            shots.append(buf.getvalue())
            labels[sha(shots[-1])] = alt
    buf = io.BytesIO()
    Image.new("RGB", (96, 48), "green").save(buf, "PNG")
    html.add_related(shots[0], maintype="image", subtype="jpeg", cid="<test-picture>")
    html.add_related(buf.getvalue(), maintype="image", subtype="png", cid="<signature>")
    for index in (1, 2, 1):
        mail.add_attachment(shots[index], maintype="image", subtype="jpeg", filename=f"IMG_{index}.jpg")
    mail.set_boundary("lab-sample-mixed")
    mail.get_payload()[0].set_boundary("lab-sample-alternative")
    html.set_boundary("lab-sample-related")
    return mail.as_bytes(), labels
