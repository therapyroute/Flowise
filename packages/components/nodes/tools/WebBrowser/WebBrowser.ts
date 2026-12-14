import { BaseLanguageModel } from '@langchain/core/language_models/base'
import { Embeddings } from '@langchain/core/embeddings'
import { CallbackManagerForToolRun } from '@langchain/core/callbacks/manager'
import { Document } from '@langchain/core/documents'
import { RunnableSequence } from '@langchain/core/runnables'
import { StringOutputParser } from '@langchain/core/output_parsers'
import { RecursiveCharacterTextSplitter } from '@langchain/textsplitters'
import { WebBrowser, getText, parseInputs } from '@langchain/classic/tools/webbrowser'
import { MemoryVectorStore } from '@langchain/classic/vectorstores/memory'
import { formatDocumentsAsString } from '@langchain/classic/util/document'
import { INode, INodeData, INodeParams } from '../../../src/Interface'
import { getBaseClasses } from '../../../src/utils'
import { automationKey, getHtmlGuarded } from './trAutomation'

// Copy of DEFAULT_HEADERS from @langchain/classic 1.0.15 (not exported), so the
// User-Agent and the rest stay what the live tool sends today. Host and Alt-Used
// are set per hop by getHtmlGuarded.
const DEFAULT_HEADERS: Record<string, string> = {
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Encoding': 'gzip, deflate',
    'Accept-Language': 'en-US,en;q=0.5',
    Connection: 'keep-alive',
    Referer: 'https://www.google.com/',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'cross-site',
    'Upgrade-Insecure-Requests': '1',
    'User-Agent': 'Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:109.0) Gecko/20100101 Firefox/111.0'
}

/**
 * The stock WebBrowser with its fetch swapped for getHtmlGuarded, which sends the
 * TherapyRoute pass key to therapyroute.com hosts only, decided per redirect hop.
 * The rest of _call mirrors @langchain/classic 1.0.15 (pinned in package.json).
 * The parent's model/embeddings fields are private, so this class keeps its own.
 */
class TrWebBrowser extends WebBrowser {
    private trModel: BaseLanguageModel
    private trEmbeddings: Embeddings
    private trTextSplitter = new RecursiveCharacterTextSplitter({ chunkSize: 2000, chunkOverlap: 200 })

    constructor(args: { model: BaseLanguageModel; embeddings: Embeddings }) {
        super(args)
        this.trModel = args.model
        this.trEmbeddings = args.embeddings
    }

    async _call(inputs: string, runManager?: CallbackManagerForToolRun): Promise<string> {
        const [baseUrl, task] = parseInputs(inputs)
        const doSummary = !task
        let text: string
        try {
            const html = await getHtmlGuarded(baseUrl, DEFAULT_HEADERS)
            text = getText(html, baseUrl, doSummary)
        } catch (e) {
            if (e) return String(e)
            return 'There was a problem connecting to the site'
        }
        const texts = await this.trTextSplitter.splitText(text)
        let context: string
        if (doSummary) {
            context = texts.slice(0, 4).join('\n')
        } else {
            const docs = texts.map((pageContent) => new Document({ pageContent, metadata: {} }))
            const vectorStore = await MemoryVectorStore.fromDocuments(docs, this.trEmbeddings)
            const results = await vectorStore.similaritySearch(task, 4, undefined, runManager?.getChild('vectorstore'))
            context = formatDocumentsAsString(results)
        }
        const input = `Text:${context}\n\nI need ${
            doSummary ? 'a summary' : task
        } from the above text, also provide up to 5 markdown links from within that would be of interest (always including URL and text). Links should be provided, if present, in markdown syntax as a list under the heading "Relevant Links:".`
        const chain = RunnableSequence.from([this.trModel, new StringOutputParser()])
        return chain.invoke(input, runManager?.getChild())
    }
}

class WebBrowser_Tools implements INode {
    label: string
    name: string
    version: number
    description: string
    type: string
    icon: string
    category: string
    baseClasses: string[]
    inputs: INodeParams[]

    constructor() {
        this.label = 'Web Browser'
        this.name = 'webBrowser'
        this.version = 1.0
        this.type = 'WebBrowser'
        this.icon = 'webBrowser.svg'
        this.category = 'Tools'
        this.description = 'Gives agent the ability to visit a website and extract information'
        this.inputs = [
            {
                label: 'Language Model',
                name: 'model',
                type: 'BaseLanguageModel'
            },
            {
                label: 'Embeddings',
                name: 'embeddings',
                type: 'Embeddings'
            }
        ]
        this.baseClasses = [this.type, ...getBaseClasses(WebBrowser)]
    }

    async init(nodeData: INodeData): Promise<any> {
        const model = nodeData.inputs?.model as BaseLanguageModel
        const embeddings = nodeData.inputs?.embeddings as Embeddings

        // TR_AUTOMATION_KEY unset: the stock tool, unchanged. Set: the guarded tool.
        if (!automationKey()) return new WebBrowser({ model, embeddings })
        return new TrWebBrowser({ model, embeddings })
    }
}

module.exports = { nodeClass: WebBrowser_Tools }
