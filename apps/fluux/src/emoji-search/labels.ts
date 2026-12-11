import ar from '@emoji-mart/data/i18n/ar.json'
import be from '@emoji-mart/data/i18n/be.json'
import cs from '@emoji-mart/data/i18n/cs.json'
import de from '@emoji-mart/data/i18n/de.json'
import en from '@emoji-mart/data/i18n/en.json'
import es from '@emoji-mart/data/i18n/es.json'
import fi from '@emoji-mart/data/i18n/fi.json'
import fr from '@emoji-mart/data/i18n/fr.json'
import it from '@emoji-mart/data/i18n/it.json'
import ko from '@emoji-mart/data/i18n/ko.json'
import nl from '@emoji-mart/data/i18n/nl.json'
import pl from '@emoji-mart/data/i18n/pl.json'
import pt from '@emoji-mart/data/i18n/pt.json'
import ru from '@emoji-mart/data/i18n/ru.json'
import uk from '@emoji-mart/data/i18n/uk.json'
import zh from '@emoji-mart/data/i18n/zh.json'
import type { SupportedLanguage } from '@/i18n/languages'

const labels: Partial<Record<SupportedLanguage, typeof en>> = {
  ar, be, cs, de, en, es, fi, fr, it, ko, nl, pl, pt, ru, uk, 'zh-CN': zh,
}

export const pickerLabels = (locale: SupportedLanguage | undefined) => (locale && labels[locale]) || en
